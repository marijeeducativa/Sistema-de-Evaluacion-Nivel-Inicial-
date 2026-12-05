import { AppState, Student, StudentEvaluationRecord, EvaluationPeriod } from '../types';
import { INITIAL_SCHOOL_INFO, INITIAL_TEACHERS, INITIAL_STUDENTS, generateInitialEvaluations, buildDefaultStudentEvaluation } from '../data/initialData';
import { INITIAL_USERS } from '../data/initialUsers';
import { extractFamilyName } from '../utils/familyName';

const STORAGE_KEY = 'minerd_evaluacion_periodica_oficial_v3';
const PENDING_SYNC_KEY = 'minerd_pending_sync_v1';
const CRON_LAST_PING_KEY = 'minerd_last_cron_ping_v1';

export function getLastCronPingTime(): number {
  if (typeof window === 'undefined') return 0;
  try {
    const raw = localStorage.getItem(CRON_LAST_PING_KEY);
    if (!raw) return 0;
    const ms = Number(raw);
    return Number.isFinite(ms) ? ms : 0;
  } catch {
    return 0;
  }
}

export function saveLastCronPingTime(isoOrMs: string | number): void {
  if (typeof window === 'undefined') return;
  try {
    const ms = typeof isoOrMs === 'number' ? isoOrMs : new Date(isoOrMs).getTime();
    if (Number.isFinite(ms) && ms > 0) {
      localStorage.setItem(CRON_LAST_PING_KEY, String(ms));
    }
  } catch {}
}

export interface PendingSyncState {
  dirtyStudentIds: string[];
  dirtyPeriodKeys: string[];
  hasStructuralEdits: boolean;
}

export function loadPendingSync(): PendingSyncState {
  if (typeof window === 'undefined') {
    return { dirtyStudentIds: [], dirtyPeriodKeys: [], hasStructuralEdits: false };
  }
  try {
    const raw = localStorage.getItem(PENDING_SYNC_KEY);
    if (!raw) {
      return { dirtyStudentIds: [], dirtyPeriodKeys: [], hasStructuralEdits: false };
    }
    const parsed = JSON.parse(raw);
    return {
      dirtyStudentIds: Array.isArray(parsed.dirtyStudentIds) ? parsed.dirtyStudentIds : [],
      dirtyPeriodKeys: Array.isArray(parsed.dirtyPeriodKeys) ? parsed.dirtyPeriodKeys : [],
      hasStructuralEdits: Boolean(parsed.hasStructuralEdits)
    };
  } catch {
    return { dirtyStudentIds: [], dirtyPeriodKeys: [], hasStructuralEdits: false };
  }
}

export function savePendingSync(pending: PendingSyncState): void {
  if (typeof window === 'undefined') return;
  try {
    if (
      pending.dirtyStudentIds.length === 0 &&
      pending.dirtyPeriodKeys.length === 0 &&
      !pending.hasStructuralEdits
    ) {
      localStorage.removeItem(PENDING_SYNC_KEY);
      return;
    }
    localStorage.setItem(PENDING_SYNC_KEY, JSON.stringify(pending));
  } catch (error) {
    console.error('Error saving pending sync state:', error);
  }
}

export function clearPendingSync(): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem(PENDING_SYNC_KEY);
  } catch {}
}

export const DEFAULT_SUPABASE_URL = (typeof import.meta !== 'undefined' && import.meta.env?.VITE_SUPABASE_URL) 
  ? String(import.meta.env.VITE_SUPABASE_URL) 
  : 'https://kbotzvpasfgpnyurdchg.supabase.co';

export const DEFAULT_SUPABASE_ANON_KEY = (typeof import.meta !== 'undefined' && import.meta.env?.VITE_SUPABASE_ANON_KEY)
  ? String(import.meta.env.VITE_SUPABASE_ANON_KEY)
  : 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imtib3R6dnBhc2ZncG55dXJkY2hnIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTA3Mzg1MjEsImV4cCI6MjEwNjMxNDUyMX0.jyaTmZ6D4whZXhvmWGzieF1lzlIK455WCSHERu8WRtc';

export function getInitialState(): AppState {
  if (typeof window === 'undefined') {
    return createFreshState();
  }

  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed.students && parsed.evaluations && parsed.schoolInfo) {
        if (!parsed.supabaseConfig?.url) {
          parsed.supabaseConfig = {
            url: DEFAULT_SUPABASE_URL,
            anonKey: DEFAULT_SUPABASE_ANON_KEY,
            tableName: 'evaluaciones_inicial',
            cronEnabled: true,
            cronFrequency: 'twice_weekly',
            cronIntervalMinutes: 5040,
            cronTask: 'keep_alive',
            totalPings: 0,
            successfulPings: 0,
            lastPingStatus: 'idle',
            executionLogs: []
          };
        } else {
          // Always sync credentials with active environment defaults and upgrade legacy high-frequency cron defaults to twice_weekly
          parsed.supabaseConfig.url = DEFAULT_SUPABASE_URL || parsed.supabaseConfig.url;
          parsed.supabaseConfig.anonKey = DEFAULT_SUPABASE_ANON_KEY || parsed.supabaseConfig.anonKey;
          parsed.supabaseConfig.tableName = parsed.supabaseConfig.tableName || 'evaluaciones_inicial';
          if (!parsed.supabaseConfig.cronUserConfigured) {
            parsed.supabaseConfig.cronFrequency = 'twice_weekly';
            parsed.supabaseConfig.cronIntervalMinutes = 5040;
          }
          if (Array.isArray(parsed.supabaseConfig.executionLogs)) {
            parsed.supabaseConfig.executionLogs = parsed.supabaseConfig.executionLogs.slice(0, 5);
          }
        }
        if (Array.isArray(parsed.students)) {
          parsed.students = parsed.students.map((st: Student) => {
            if (!st.parentName || st.parentName.includes(' / ') || !st.parentName.startsWith('Familia ')) {
              return {
                ...st,
                parentName: extractFamilyName(st.fullName)
              };
            }
            return st;
          });
        }

        // Ensure users list is populated and contains all required initial users
        if (!parsed.users || !Array.isArray(parsed.users) || parsed.users.length === 0) {
          parsed.users = INITIAL_USERS;
        } else {
          // Merge any missing initial users by email and sync admin name
          const existingEmails = new Set(parsed.users.map((u: any) => u.email.toLowerCase()));
          INITIAL_USERS.forEach(initUser => {
            if (!existingEmails.has(initUser.email.toLowerCase())) {
              parsed.users.push(initUser);
            }
          });

          // Ensure admin user name is Víctor Valdez
          parsed.users = parsed.users.map((u: any) => {
            if (u.email && u.email.toLowerCase() === 'vivaldez@gmail.com') {
              return { ...u, name: 'Víctor Valdez' };
            }
            return u;
          });
        }

        return parsed;
      }
    }
  } catch (error) {
    console.error('Error loading state from localStorage:', error);
  }

  return createFreshState();
}

export function resetEvaluationsOnly(state: AppState): AppState {
  const cleanEvals: Record<string, any> = {};
  state.students.forEach(st => {
    cleanEvals[st.id] = buildDefaultStudentEvaluation(st);
  });
  return {
    ...state,
    evaluations: cleanEvals
  };
}

export function createFreshState(): AppState {
  const evaluations = generateInitialEvaluations(INITIAL_STUDENTS);
  return {
    schoolInfo: INITIAL_SCHOOL_INFO,
    teachers: INITIAL_TEACHERS,
    students: INITIAL_STUDENTS,
    evaluations,
    supabaseConfig: {
      url: DEFAULT_SUPABASE_URL,
      anonKey: DEFAULT_SUPABASE_ANON_KEY,
      tableName: 'evaluaciones_inicial',
      cronEnabled: true,
      cronFrequency: 'twice_weekly',
      cronIntervalMinutes: 5040,
      cronTask: 'keep_alive',
      totalPings: 0,
      successfulPings: 0,
      lastPingStatus: 'idle',
      executionLogs: []
    },
    customPhrases: [],
    selectedGrade: 'Preprimario',
    selectedSection: 'A',
    currentPeriod: 'P1',
    users: INITIAL_USERS
  };
}

export function markLocalUserEdit(): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem('minerd_last_user_edit', Date.now().toString());
  } catch {}
}

export function getLastUserEditTime(): number {
  if (typeof window === 'undefined') return 0;
  try {
    const raw = localStorage.getItem('minerd_last_user_edit');
    return raw ? parseInt(raw, 10) : 0;
  } catch {
    return 0;
  }
}

export function saveStateToStorage(state: AppState, isUserEdit: boolean = false): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    if (isUserEdit) {
      markLocalUserEdit();
    }
  } catch (error) {
    console.error('Error saving state to localStorage:', error);
  }
}

export function exportStateAsJson(state: AppState): void {
  const dataStr = 'data:text/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(state, null, 2));
  const downloadAnchor = document.createElement('a');
  const dateStr = new Date().toISOString().slice(0, 10);
  downloadAnchor.setAttribute('href', dataStr);
  downloadAnchor.setAttribute('download', `MINERD_Evaluacion_${state.schoolInfo.code || 'Centro'}_${dateStr}.json`);
  document.body.appendChild(downloadAnchor);
  downloadAnchor.click();
  downloadAnchor.remove();
}

export function exportSectionStateAsJson(state: AppState, grade: string, section: string): void {
  const sectionStudents = state.students.filter(s => s.grade === grade && s.section === section);
  const sectionStudentIds = new Set(sectionStudents.map(s => s.id));
  const sectionEvaluations: Record<string, StudentEvaluationRecord> = {};
  Object.keys(state.evaluations || {}).forEach(studentId => {
    if (sectionStudentIds.has(studentId)) {
      sectionEvaluations[studentId] = state.evaluations[studentId];
    }
  });

  const payload = {
    schoolInfo: state.schoolInfo,
    grade,
    section,
    exportedAt: new Date().toISOString(),
    students: sectionStudents,
    evaluations: sectionEvaluations,
    customPhrases: state.customPhrases || []
  };

  const dataStr = 'data:text/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(payload, null, 2));
  const downloadAnchor = document.createElement('a');
  const dateStr = new Date().toISOString().slice(0, 10);
  const cleanGrade = grade.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, '_');
  downloadAnchor.setAttribute('href', dataStr);
  downloadAnchor.setAttribute('download', `Respaldo_${cleanGrade}_Sec_${section}_${dateStr}.json`);
  document.body.appendChild(downloadAnchor);
  downloadAnchor.click();
  downloadAnchor.remove();
}

export function mergeEvaluations(
  cloudEvals: Record<string, StudentEvaluationRecord> = {},
  localEvals: Record<string, StudentEvaluationRecord> = {},
  dirtyStudentIds?: Set<string>,
  dirtyPeriodKeys?: Set<string>
): Record<string, StudentEvaluationRecord> {
  const merged: Record<string, StudentEvaluationRecord> = { ...cloudEvals };

  Object.keys(localEvals || {}).forEach(studentId => {
    const isStudentDirty = dirtyStudentIds?.has(studentId) ?? false;

    if (!merged[studentId]) {
      merged[studentId] = localEvals[studentId];
      return;
    }

    const periods: EvaluationPeriod[] = ['P1', 'P2', 'P3'];
    periods.forEach(p => {
      const localPeriod = localEvals[studentId]?.[p];
      const cloudPeriod = merged[studentId]?.[p];
      const hasGranularDirty = dirtyPeriodKeys !== undefined && dirtyPeriodKeys.size > 0;
      const isPeriodDirty =
        (dirtyPeriodKeys?.has(`${studentId}|||${p}`) ?? false) ||
        (!hasGranularDirty && isStudentDirty);

      if (!cloudPeriod && localPeriod) {
        merged[studentId] = {
          ...merged[studentId],
          [p]: localPeriod
        };
        return;
      }

      if (localPeriod && cloudPeriod) {
        const localTime = localPeriod.updatedAt ? new Date(localPeriod.updatedAt).getTime() : 0;
        const cloudTime = cloudPeriod.updatedAt ? new Date(cloudPeriod.updatedAt).getTime() : 0;

        const localHasScores = Object.values(localPeriod.scores || {}).some(v => v !== '');
        const cloudHasScores = Object.values(cloudPeriod.scores || {}).some(v => v !== '');

        const localHasObs = !!(localPeriod.observations?.strengths?.trim() || localPeriod.observations?.recommendations?.trim());
        const cloudHasObs = !!(cloudPeriod.observations?.strengths?.trim() || cloudPeriod.observations?.recommendations?.trim());

        // If this browser explicitly edited this student+period (even if device clock is slightly behind), trust localPeriod
        if (isPeriodDirty && (dirtyPeriodKeys?.has(`${studentId}|||${p}`) || localTime >= cloudTime)) {
          merged[studentId] = {
            ...merged[studentId],
            [p]: {
              ...localPeriod,
              isCompleted: !!(localPeriod.observations?.strengths?.trim() && localPeriod.observations?.recommendations?.trim()),
              updatedAt: localTime > cloudTime ? localPeriod.updatedAt : new Date(Math.max(Date.now(), cloudTime + 1)).toISOString()
            }
          };
          return;
        }

        // If local is completely untouched/empty, always preserve cloud data
        if (!localHasScores && !localHasObs && localTime === 0) {
          return;
        }

        // Non-destructive merge prioritizing populated & newer period fields
        const mergedScores = { ...(cloudPeriod.scores || {}) };
        Object.keys(localPeriod.scores || {}).forEach(k => {
          const localVal = localPeriod.scores[k];
          const cloudVal = mergedScores[k];
          if (localVal && (!cloudVal || localTime > cloudTime)) {
            mergedScores[k] = localVal;
          } else if (localTime > cloudTime && !localVal && cloudVal && isPeriodDirty) {
            mergedScores[k] = '';
          }
        });

        let mergedObs = cloudPeriod.observations || { strengths: '', recommendations: '' };
        if (localHasObs && (!cloudHasObs || localTime > cloudTime)) {
          mergedObs = localPeriod.observations;
        }

        const mergedAttendance =
          localTime > cloudTime && localPeriod.attendance?.diasLaborados
            ? localPeriod.attendance
            : cloudPeriod.attendance?.diasLaborados
            ? cloudPeriod.attendance
            : localPeriod.attendance;

        merged[studentId] = {
          ...merged[studentId],
          [p]: {
            ...cloudPeriod,
            scores: mergedScores,
            observations: mergedObs,
            attendance: mergedAttendance,
            isCompleted: !!(mergedObs.strengths?.trim() && mergedObs.recommendations?.trim()),
            updatedAt: localTime > cloudTime ? localPeriod.updatedAt : cloudPeriod.updatedAt
          }
        };
      }
    });
  });

  return merged;
}

/**
 * Detects any student/period where the merged (local+cloud) evaluations contain
 * newer timestamps or populated scores/observations that are missing or stale in Supabase.
 * Allows self-healing auto-push if a teacher's device previously failed to upload or closed mid-save.
 */
export function findUnsyncedEvaluationKeys(
  cloudEvals: Record<string, StudentEvaluationRecord> = {},
  mergedEvals: Record<string, StudentEvaluationRecord> = {}
): { studentIds: string[]; periodKeys: string[] } {
  const studentIdSet = new Set<string>();
  const periodKeys: string[] = [];
  const periods: EvaluationPeriod[] = ['P1', 'P2', 'P3'];

  Object.keys(mergedEvals || {}).forEach(studentId => {
    const mergedRec = mergedEvals[studentId];
    const cloudRec = cloudEvals[studentId];
    if (!mergedRec) return;

    periods.forEach(p => {
      const mPeriod = mergedRec[p];
      if (!mPeriod) return;

      const cPeriod = cloudRec?.[p];
      const mScores = mPeriod.scores || {};
      const cScores = cPeriod?.scores || {};

      const mHasScores = Object.values(mScores).some(v => v !== '');
      const mHasObs = !!(mPeriod.observations?.strengths?.trim() || mPeriod.observations?.recommendations?.trim());

      if (!cPeriod) {
        if (mHasScores || mHasObs) {
          studentIdSet.add(studentId);
          periodKeys.push(`${studentId}|||${p}`);
        }
        return;
      }

      const mTime = mPeriod.updatedAt ? new Date(mPeriod.updatedAt).getTime() : 0;
      const cTime = cPeriod.updatedAt ? new Date(cPeriod.updatedAt).getTime() : 0;

      const scoresDiffer = Object.keys(mScores).some(k => (mScores[k] || '') !== (cScores[k] || ''));
      const obsDiffer =
        (mPeriod.observations?.strengths || '') !== (cPeriod.observations?.strengths || '') ||
        (mPeriod.observations?.recommendations || '') !== (cPeriod.observations?.recommendations || '');
      const attDiffer =
        (mPeriod.attendance?.diasLaborados || 0) !== (cPeriod.attendance?.diasLaborados || 0) ||
        (mPeriod.attendance?.presentes || 0) !== (cPeriod.attendance?.presentes || 0) ||
        (mPeriod.attendance?.ausenciasJustificadas || 0) !== (cPeriod.attendance?.ausenciasJustificadas || 0) ||
        (mPeriod.attendance?.ausenciasInjustificadas || 0) !== (cPeriod.attendance?.ausenciasInjustificadas || 0);

      if ((mTime > cTime && (scoresDiffer || obsDiffer || attDiffer)) || (!cTime && (mHasScores || mHasObs))) {
        studentIdSet.add(studentId);
        periodKeys.push(`${studentId}|||${p}`);
      } else if (scoresDiffer || obsDiffer) {
        // Even without timestamp diff, check if merged has non-empty data missing in cloud
        const hasExtraScore = Object.keys(mScores).some(k => mScores[k] && !cScores[k]);
        const hasExtraObs =
          (!!mPeriod.observations?.strengths?.trim() && !cPeriod.observations?.strengths?.trim()) ||
          (!!mPeriod.observations?.recommendations?.trim() && !cPeriod.observations?.recommendations?.trim());
        if (hasExtraScore || hasExtraObs) {
          studentIdSet.add(studentId);
          periodKeys.push(`${studentId}|||${p}`);
        }
      }
    });
  });

  return {
    studentIds: Array.from(studentIdSet),
    periodKeys
  };
}
