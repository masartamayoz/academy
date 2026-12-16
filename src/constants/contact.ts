export const ACADEMY_CONTACT = {
  whatsapp: {
    countryCode: '216',
    localNumber: '98346706',
    internationalDisplay: '+216 98 346 706',
    waNumber: '21698346706',
    baseUrl: 'https://wa.me/21698346706',
    defaultMessage:
      'السلام عليكم، أريد الاستفسار عن عروض أكاديمية مسار التميز والاشتراك في الدروس.',
  },
  messenger: {
    url: 'https://m.me/akadymyt.msar.altmyz',
    label: 'مسنجر',
  },
  email: 'academy.masartamayoz@gmail.com',
} as const;

export function buildWhatsAppUrl(
  message: string = ACADEMY_CONTACT.whatsapp.defaultMessage
): string {
  const trimmed = message.trim();
  if (!trimmed) {
    return ACADEMY_CONTACT.whatsapp.baseUrl;
  }
  return `${ACADEMY_CONTACT.whatsapp.baseUrl}?text=${encodeURIComponent(trimmed)}`;
}
