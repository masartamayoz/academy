import express from 'express';
import cors from 'cors';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import {
  initializeApp as initializeAdminApp,
  getApps as getAdminApps,
  getApp as getAdminApp,
} from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import {
  getFirestore as getAdminFirestore,
  FieldValue as AdminFieldValue,
} from 'firebase-admin/firestore';
import {
  verifyFirebaseIdToken,
  authorizeAndSignCloudinaryUpload,
} from './server/cloudinaryAuth';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function loadLocalEnvFile(): void {
  try {
    const envPath = path.resolve(__dirname, '.env');
    if (!fs.existsSync(envPath)) return;
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (val && (!process.env[key] || !String(process.env[key]).trim())) {
        process.env[key] = val;
      }
    }
  } catch {
    // Non-fatal env file read
  }
}

const require = createRequire(import.meta.url);
const {
  verifyEmailPasswordWithIdentityToolkit,
  createAuthService,
} = require('./functions/authService.js');
const { extractClientIp } = require('./functions/securityHelpers.js');

export interface PhoneLoginHandlerService {
  performPhonePasswordLogin: (params: {
    phone: string;
    countryDialCode?: string;
    password: string;
    clientIp?: string;
    skipAccountMutations?: boolean;
  }) => Promise<{
    customToken: string;
    migrated?: boolean;
    requiresPasswordUpgrade?: boolean;
    role?: string;
  }>;
}

let cachedPhoneAuthService: PhoneLoginHandlerService | null = null;

function readAppletFirebaseConfig(): { projectId: string; firestoreDatabaseId?: string } {
  const configPath = path.resolve(__dirname, 'firebase-applet-config.json');
  const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
    projectId?: string;
    firestoreDatabaseId?: string;
  };
  const projectId = String(parsed.projectId || '').trim();
  if (!projectId || projectId === 'remixed-project-id') {
    throw new Error('Firebase projectId is not configured in firebase-applet-config.json');
  }
  return {
    projectId,
    firestoreDatabaseId: parsed.firestoreDatabaseId,
  };
}

function getServerPhoneAuthService(): PhoneLoginHandlerService {
  if (cachedPhoneAuthService) {
    return cachedPhoneAuthService;
  }

  const appletConfig = readAppletFirebaseConfig();
  const adminApp = getAdminApps().length
    ? getAdminApp()
    : initializeAdminApp({ projectId: appletConfig.projectId });

  const db =
    appletConfig.firestoreDatabaseId && appletConfig.firestoreDatabaseId !== '(default)'
      ? getAdminFirestore(adminApp, appletConfig.firestoreDatabaseId)
      : getAdminFirestore(adminApp);

  cachedPhoneAuthService = createAuthService({
    authAdmin: getAdminAuth(adminApp),
    db,
    FieldValue: AdminFieldValue,
    verifyEmailPasswordFn: verifyEmailPasswordWithIdentityToolkit,
    createError: (code: string, message: string) =>
      Object.assign(new Error(message), { code }),
  }) as PhoneLoginHandlerService;

  return cachedPhoneAuthService;
}

function isAdminBackendUnavailableError(err: unknown): boolean {
  const code = String((err as { code?: unknown })?.code ?? '').toLowerCase();
  const msg = String((err as { message?: unknown })?.message || '').toLowerCase();
  return (
    code === '7' ||
    code === '16' ||
    code === 'permission-denied' ||
    code.includes('app/invalid-credential') ||
    msg.includes('permission_denied') ||
    msg.includes('insufficient permissions') ||
    msg.includes('missing or insufficient permissions') ||
    msg.includes('could not load the default credentials') ||
    msg.includes('iamcredentials') ||
    msg.includes('signblob') ||
    msg.includes('must be initialized') ||
    msg.includes('failed to fetch') ||
    msg.includes('enotfound')
  );
}

export function createApiRouter(options: { phoneAuthService?: PhoneLoginHandlerService } = {}) {
  const router = express.Router();

  // Cloudinary Signed Upload Signature Endpoint
  // Strictly verifies Firebase ID Token + Role + public_id pattern before signing
  router.post('/api/cloudinary/sign', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const tokenMatch = authHeader.match(/^Bearer\s+(.+)$/i);
      if (!tokenMatch) {
        return res.status(401).json({ error: 'Unauthorized: Missing Firebase ID token' });
      }

      let decodedToken;
      try {
        decodedToken = await verifyFirebaseIdToken(tokenMatch[1].trim());
      } catch (authErr: any) {
        return res.status(401).json({
          error: `Unauthorized: ${authErr?.message || 'Invalid Firebase ID token'}`,
        });
      }

      const { public_id } = req.body || {};
      const apiSecret = process.env.CLOUDINARY_API_SECRET;
      const apiKey = process.env.CLOUDINARY_API_KEY || '133245976525348';
      const cloudName =
        process.env.VITE_CLOUDINARY_CLOUD_NAME || process.env.CLOUDINARY_CLOUD_NAME || 'dv5xhvkr3';

      if (!apiSecret) {
        console.error('CLOUDINARY_API_SECRET is missing from server environment');
        return res.status(500).json({
          error: 'CLOUDINARY_API_SECRET is not configured on the server',
          code: 'server/missing-cloudinary-secret',
        });
      }

      const result = authorizeAndSignCloudinaryUpload({
        publicId: public_id,
        decodedToken,
        apiSecret,
        apiKey,
        cloudName,
      });

      if (!result.ok) {
        return res.status(result.status).json({ error: result.error });
      }

      return res.json(result.data);
    } catch (err: any) {
      console.error('Error generating Cloudinary signature:', err);
      return res.status(500).json({ error: err?.message || 'Internal server error' });
    }
  });

  // Phone + Password Login Endpoint (Spark-compatible replacement for Cloud Functions)
  // Verifies existing Email/Google/Legacy/Admin accounts read-only (skipAccountMutations: true)
  // and issues a Firebase Custom Token for the original UID without SMS/OTP.
  router.post('/api/auth/phone-login', async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
      const countryDialCode =
        typeof body.countryDialCode === 'string' && body.countryDialCode.trim()
          ? body.countryDialCode.trim()
          : '+216';
      const password = typeof body.password === 'string' ? body.password : '';

      if (!phone || !password || phone.length > 64 || password.length > 256 || countryDialCode.length > 16) {
        return res.status(400).json({
          error: 'رقم الهاتف وكلمة المرور مطلوبان',
          code: 'invalid-argument',
        });
      }

      const authService = options.phoneAuthService || getServerPhoneAuthService();
      const result = await authService.performPhonePasswordLogin({
        phone,
        countryDialCode,
        password,
        clientIp: extractClientIp(req),
        skipAccountMutations: true,
      });

      return res.status(200).json(result);
    } catch (err: any) {
      const errCode = String(err?.code || '');
      if (errCode === 'invalid-argument') {
        return res.status(400).json({
          error: err?.message || 'بيانات غير صالحة',
          code: 'invalid-argument',
        });
      }
      if (errCode === 'unauthenticated') {
        return res.status(401).json({
          error: err?.message || 'بيانات الدخول غير صحيحة',
          code: 'unauthenticated',
        });
      }
      if (errCode === 'resource-exhausted') {
        return res.status(429).json({
          error: err?.message || 'تم تجاوز الحد المسموح من المحاولات',
          code: 'resource-exhausted',
        });
      }
      if (isAdminBackendUnavailableError(err)) {
        console.error('Phone login backend unavailable (Admin SDK / IAM):', err?.message || err);
        return res.status(503).json({
          error: 'خدمة تسجيل الدخول عبر الخادم غير متاحة حالياً',
          code: 'server/firebase-admin-unavailable',
        });
      }
      console.error('Unexpected phone login error:', err);
      return res.status(500).json({
        error: 'حدث خطأ غير متوقع أثناء تسجيل الدخول',
        code: 'server/internal',
      });
    }
  });

  // Health check endpoint
  router.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'Masar Tamayoz Backend',
      timestamp: new Date().toISOString(),
    });
  });

  return router;
}

function resolveServerPort(): number {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    } else if (arg === '--port' && args[i + 1]) {
      const parsed = Number(args[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    }
  }

  const envPort = Number(process.env.PORT);
  const nginxPort = Number(process.env.NGINX_PORT);
  if (
    Number.isInteger(envPort) &&
    envPort > 0 &&
    (!Number.isInteger(nginxPort) || envPort !== nginxPort)
  ) {
    return envPort;
  }

  const defaultPort = Number(process.env.DEFAULT_APP_PORT);
  if (Number.isInteger(defaultPort) && defaultPort > 0) {
    return defaultPort;
  }

  return 3000;
}

function resolveServerHost(): string {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--host=')) {
      const val = arg.slice('--host='.length).trim();
      if (val) return val;
    } else if (arg === '--host' && args[i + 1]) {
      const val = args[i + 1].trim();
      if (val) return val;
    }
  }
  return '0.0.0.0';
}

async function startServer() {
  loadLocalEnvFile();
  const app = express();
  app.set('trust proxy', 1);
  const PORT = resolveServerPort();
  const HOST = resolveServerHost();

  app.use(cors());
  app.use(express.json());
  app.use(createApiRouter());

  const isProduction = process.env.NODE_ENV === 'production';

  if (!isProduction) {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.use((_req, res) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`Server listening on http://${HOST}:${PORT}`);
  });
}

// Start HTTP server only when executed directly (allows safe import in tests)
const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
