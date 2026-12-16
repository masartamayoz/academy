export interface AttendanceRecord {
  userId: string;
  userName: string;
  userType: string;
  groupId: string;
  groupName: string;
  meetLink: string;
  sessionId?: string;
}

export async function recordAttendanceAndOpenMeet(
  record: AttendanceRecord,
  deps?: {
    persistAttendance?: (payload: Record<string, unknown>) => Promise<unknown>;
    openUrl?: (url: string) => void;
    onPersistError?: (error: unknown) => void;
  }
): Promise<{ attendanceLogged: boolean; meetOpened: boolean }> {
  let attendanceLogged = false;
  let meetOpened = false;

  try {
    if (deps?.persistAttendance) {
      await deps.persistAttendance({
        ...record,
        timestamp: new Date().toISOString(),
      });
    } else {
      const [{ db }, { collection, addDoc, serverTimestamp }] = await Promise.all([
        import('./firebase'),
        import('firebase/firestore'),
      ]);
      await addDoc(collection(db, 'attendance'), {
        ...record,
        timestamp: serverTimestamp(),
      });
    }
    attendanceLogged = true;
  } catch (error) {
    if (deps?.onPersistError) {
      deps.onPersistError(error);
    } else {
      console.warn('Non-blocking attendance logging failure:', error);
    }
  }

  if (record.meetLink) {
    if (deps?.openUrl) {
      deps.openUrl(record.meetLink);
      meetOpened = true;
    } else if (typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(record.meetLink, '_blank', 'noopener,noreferrer');
      meetOpened = true;
    }
  }

  return { attendanceLogged, meetOpened };
}

export const logAttendance = async (record: AttendanceRecord) => {
  return recordAttendanceAndOpenMeet(record);
};
