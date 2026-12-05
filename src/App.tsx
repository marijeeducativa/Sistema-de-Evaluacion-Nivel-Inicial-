import React, { useState, useEffect, useRef, useCallback } from 'react';
import { 
  AppState, 
  GradeLevel, 
  EvaluationPeriod, 
  ScoreValue, 
  SchoolInfo, 
  SupabaseConfig, 
  Student,
  CustomPhrase,
  AppUser
} from './types';
import { 
  getInitialState, 
  saveStateToStorage, 
  createFreshState,
  resetEvaluationsOnly,
  mergeEvaluations,
  markLocalUserEdit,
  loadPendingSync,
  savePendingSync,
  findUnsyncedEvaluationKeys,
  getLastCronPingTime,
  saveLastCronPingTime,
  PendingSyncState
} from './services/storage';
import { 
  syncStateToSupabase, 
  fetchLatestStateFromSupabase, 
  runCronMaintenanceTask, 
  getCronIntervalMs 
} from './services/supabaseService';
import { exportSectionSheetToExcel } from './services/excelExport';
import { buildDefaultStudentEvaluation } from './data/initialData';
import { extractFamilyName } from './utils/familyName';
import { Header } from './components/Header';
import { SectionPortalLanding } from './components/SectionPortalLanding';
import { Dashboard } from './components/Dashboard';
import { EvaluationMatrix } from './components/EvaluationMatrix';
import { QualitativeObservations } from './components/QualitativeObservations';
import { ReportCardView } from './components/ReportCardView';
import { PedagogicalReport } from './components/PedagogicalReport';
import { StudentListView } from './components/StudentListView';
import { SchoolSettingsModal } from './components/SchoolSettingsModal';
import { StudentManager } from './components/StudentManager';
import { TeacherAccessModal } from './components/TeacherAccessModal';
import { MoveStudentModal } from './components/MoveStudentModal';
import { LoginScreen } from './components/LoginScreen';
import { TeacherDashboard } from './components/TeacherDashboard';
import { UserProfileModal } from './components/UserProfileModal';
import { UserManagerModal } from './components/UserManagerModal';
import { BulkObservationsModal } from './components/BulkObservationsModal';
import { AnalyticalReportsView } from './components/AnalyticalReportsView';
import { getIndicatorsByGrade } from './data/minerdCurriculum';
import {
  getAvailableSectionsForGrade,
  getTeacherActiveClassroom,
  getUserAssignedClassrooms,
  userHasAccessToClassroom
} from './utils/classroomUtils';

export default function App() {
  const [state, setState] = useState<AppState>(getInitialState);

  // Authentication State with persistent session in localStorage
  const [currentUser, setCurrentUser] = useState<AppUser | null>(() => {
    if (typeof window === 'undefined') return null;
    try {
      const raw = localStorage.getItem('minerd_auth_session');
      if (raw) {
        const parsed = JSON.parse(raw);
        const users = getInitialState().users || [];
        const found = users.find((u: AppUser) => u.id === parsed.id || u.email.toLowerCase() === parsed.email?.toLowerCase());
        if (found) return found;
      }
    } catch (e) {
      console.error('Error loading auth session:', e);
    }
    return null;
  });

  const [activeTab, setActiveTab] = useState<'portal' | 'matrix' | 'observations' | 'bulletin' | 'dashboard' | 'students' | 'teacher-dashboard' | 'reports'>(() => {
    return 'dashboard';
  });
  const [reportInitialMode, setReportInitialMode] = useState<'section' | 'general'>('general');
  
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isStudentManagerOpen, setIsStudentManagerOpen] = useState(false);
  const [isTeacherAccessOpen, setIsTeacherAccessOpen] = useState(false);
  const [isMoveModalOpen, setIsMoveModalOpen] = useState(false);
  const [isProfileOpen, setIsProfileOpen] = useState(false);
  const [isUserManagerOpen, setIsUserManagerOpen] = useState(false);
  const [isBulkObservationsOpen, setIsBulkObservationsOpen] = useState(false);
  const [moveStudentTargetId, setMoveStudentTargetId] = useState<string | undefined>();
  const [targetStudentForDetails, setTargetStudentForDetails] = useState<string | undefined>();

  // Helper that guarantees strictly monotonic ISO timestamps even across clock skew or fast edits
  const bumpPeriodTimestamp = (prevIso?: string): string => {
    const prevMs = prevIso ? new Date(prevIso).getTime() : 0;
    const nextMs = Math.max(Date.now(), Number.isFinite(prevMs) ? prevMs + 1 : 0);
    return new Date(nextMs).toISOString();
  };

  // Persistent Cloud Auto-Sync State & Multi-Device Conflict-Free Refs
  const initialPendingRef = useRef<PendingSyncState | null>(null);
  if (initialPendingRef.current === null) {
    initialPendingRef.current = loadPendingSync();
  }

  const [pendingSyncCount, setPendingSyncCount] = useState<number>(() => {
    const p = initialPendingRef.current!;
    return p.dirtyStudentIds.length + (p.hasStructuralEdits && p.dirtyStudentIds.length === 0 ? 1 : 0);
  });
  const [cloudSyncStatus, setCloudSyncStatus] = useState<'idle' | 'saving' | 'synced' | 'error'>('synced');
  const [lastCloudSyncTime, setLastCloudSyncTime] = useState<string>('');
  const autoSaveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryCountRef = useRef(0);
  const isInitialMount = useRef(true);
  const currentUserRef = useRef<AppUser | null>(currentUser);
  const stateRef = useRef<AppState>(state);
  const dirtyStudentIdsRef = useRef<Set<string>>(new Set(initialPendingRef.current.dirtyStudentIds));
  const dirtyPeriodKeysRef = useRef<Set<string>>(new Set(initialPendingRef.current.dirtyPeriodKeys));
  const hasStructuralEditsRef = useRef<boolean>(initialPendingRef.current.hasStructuralEdits);
  const hasPendingLocalSyncRef = useRef<boolean>(
    initialPendingRef.current.dirtyStudentIds.length > 0 ||
    initialPendingRef.current.dirtyPeriodKeys.length > 0 ||
    initialPendingRef.current.hasStructuralEdits
  );
  const skipPreMergeOnceRef = useRef(false);
  const isSyncingRef = useRef(false);
  const queuedPushRef = useRef(false);
  const lastKnownCloudUpdatedAtRef = useRef<string>('');
  const lastPullCheckMsRef = useRef<number>(0);
  const executeCloudPushRef = useRef<((targetState: AppState) => Promise<void>) | null>(null);

  useEffect(() => {
    currentUserRef.current = currentUser;
  }, [currentUser]);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const persistPendingSync = useCallback(() => {
    const pending: PendingSyncState = {
      dirtyStudentIds: Array.from(dirtyStudentIdsRef.current),
      dirtyPeriodKeys: Array.from(dirtyPeriodKeysRef.current),
      hasStructuralEdits: hasStructuralEditsRef.current
    };
    savePendingSync(pending);
    const hasPending =
      pending.dirtyStudentIds.length > 0 ||
      pending.dirtyPeriodKeys.length > 0 ||
      pending.hasStructuralEdits;
    hasPendingLocalSyncRef.current = hasPending;
    const count =
      pending.dirtyStudentIds.length +
      (pending.hasStructuralEdits && pending.dirtyStudentIds.length === 0 ? 1 : 0);
    setPendingSyncCount(count);
  }, []);

  const markStudentsDirty = useCallback((studentIds: string[], period?: EvaluationPeriod) => {
    markLocalUserEdit();
    studentIds.forEach(id => {
      if (id) {
        dirtyStudentIdsRef.current.add(id);
        if (period) {
          dirtyPeriodKeysRef.current.add(`${id}|||${period}`);
        }
      }
    });
    persistPendingSync();
  }, [persistPendingSync]);

  const markStructuralDirty = useCallback(() => {
    markLocalUserEdit();
    hasStructuralEditsRef.current = true;
    persistPendingSync();
  }, [persistPendingSync]);

  // Enforce teacher classroom lock on currentUser change (supports multi-classroom assignments)
  useEffect(() => {
    if (currentUser?.role === 'docente') {
      const assigned = getUserAssignedClassrooms(currentUser);
      if (assigned.length > 0) {
        setState(prev => {
          if (!userHasAccessToClassroom(currentUser, prev.selectedGrade, prev.selectedSection)) {
            return {
              ...prev,
              selectedGrade: assigned[0].grade,
              selectedSection: assigned[0].section
            };
          }
          return prev;
        });
      }
    }
  }, [currentUser]);

  // Keep logged-in currentUser synced when users list updates from cloud
  useEffect(() => {
    if (!currentUser || hasStructuralEditsRef.current) return;
    const updated = (state.users || []).find(u => u.id === currentUser.id);
    if (updated && JSON.stringify(updated) !== JSON.stringify(currentUser)) {
      setCurrentUser(updated);
    }
  }, [state.users, currentUser]);

  // 1. Pull latest state from Supabase & merge safely (uses 60-byte updated_at check when possible)
  const pullLatestCloudState = useCallback(async (showSpinner: boolean = false, forceFull: boolean = false) => {
    const cfg = stateRef.current.supabaseConfig;
    const schoolCode = stateRef.current.schoolInfo?.code || '05102';
    if (!cfg.url || !cfg.anonKey || isSyncingRef.current) return;

    lastPullCheckMsRef.current = Date.now();

    try {
      if (showSpinner) setCloudSyncStatus('saving');
      const knownVersion = forceFull ? undefined : (lastKnownCloudUpdatedAtRef.current || undefined);
      const res = await fetchLatestStateFromSupabase(cfg, schoolCode, knownVersion);

      if (res.success && res.unchanged) {
        if (hasPendingLocalSyncRef.current) {
          setTimeout(() => {
            executeCloudPushRef.current?.(stateRef.current);
          }, 150);
        } else {
          setCloudSyncStatus('synced');
        }
        return;
      }

      if (res.success && res.data) {
        if (res.updatedAt) {
          lastKnownCloudUpdatedAtRef.current = res.updatedAt;
        }
        const normalizedStudents = (res.data.students || []).map((st: Student) => {
          if (!st.parentName || st.parentName.includes(' / ') || !st.parentName.startsWith('Familia ')) {
            return {
              ...st,
              parentName: extractFamilyName(st.fullName)
            };
          }
          return st;
        });

        const currentLocal = stateRef.current;
        const preCheckMerged = mergeEvaluations(
          res.data.evaluations || {},
          currentLocal.evaluations || {},
          dirtyStudentIdsRef.current,
          dirtyPeriodKeysRef.current
        );
        const unsynced = findUnsyncedEvaluationKeys(res.data.evaluations || {}, preCheckMerged);

        if (unsynced.studentIds.length > 0) {
          unsynced.studentIds.forEach(id => dirtyStudentIdsRef.current.add(id));
          unsynced.periodKeys.forEach(key => dirtyPeriodKeysRef.current.add(key));
          persistPendingSync();
        }

        setState(prev => {
          const mergedEvaluations = mergeEvaluations(
            res.data!.evaluations || {},
            prev.evaluations || {},
            dirtyStudentIdsRef.current,
            dirtyPeriodKeysRef.current
          );

          const activeUser = currentUserRef.current;
          const isDocente = activeUser?.role === 'docente';
          const syncedUsers = hasStructuralEditsRef.current
            ? prev.users
            : ((res.data!.users && res.data!.users.length > 0) ? res.data!.users : prev.users);
          const refreshedActiveUser = isDocente
            ? (syncedUsers?.find(u => u.id === activeUser?.id) || activeUser)
            : activeUser;
          const activeDocenteClassroom = isDocente
            ? getTeacherActiveClassroom(refreshedActiveUser, prev.selectedGrade, prev.selectedSection)
            : null;
          const targetGrade = activeDocenteClassroom
            ? activeDocenteClassroom.grade
            : (prev.selectedGrade || res.data!.selectedGrade || 'Preprimario');

          const targetSection = activeDocenteClassroom
            ? activeDocenteClassroom.section
            : (prev.selectedSection || res.data!.selectedSection || 'A');

          const mergedState: AppState = {
            ...res.data!,
            students: hasStructuralEditsRef.current
              ? prev.students
              : (normalizedStudents.length > 0 ? normalizedStudents : prev.students),
            teachers: hasStructuralEditsRef.current
              ? prev.teachers
              : (res.data!.teachers && res.data!.teachers.length > 0 ? res.data!.teachers : prev.teachers),
            schoolInfo: hasStructuralEditsRef.current ? prev.schoolInfo : (res.data!.schoolInfo || prev.schoolInfo),
            evaluations: mergedEvaluations,
            selectedGrade: targetGrade,
            selectedSection: targetSection,
            users: hasStructuralEditsRef.current
              ? prev.users
              : ((res.data!.users && res.data!.users.length > 0) ? res.data!.users : prev.users),
            supabaseConfig: {
              ...res.data!.supabaseConfig,
              ...prev.supabaseConfig,
              url: prev.supabaseConfig.url || res.data!.supabaseConfig.url,
              anonKey: prev.supabaseConfig.anonKey || res.data!.supabaseConfig.anonKey,
            }
          };

          stateRef.current = mergedState;
          saveStateToStorage(mergedState, false);
          return mergedState;
        });

        if (res.updatedAt) {
          setLastCloudSyncTime(new Date(res.updatedAt).toLocaleTimeString());
        }

        // Self-healing push if this device had unsynced localStorage evaluations or pending structural edits
        if (hasPendingLocalSyncRef.current) {
          setTimeout(() => {
            executeCloudPushRef.current?.(stateRef.current);
          }, 150);
        } else {
          setCloudSyncStatus('synced');
        }
      } else if (res.notFound) {
        if (hasPendingLocalSyncRef.current) {
          setTimeout(() => {
            executeCloudPushRef.current?.(stateRef.current);
          }, 150);
        } else if (showSpinner) {
          setCloudSyncStatus('synced');
        }
      } else if (showSpinner) {
        setCloudSyncStatus('error');
      }
    } catch (err) {
      console.warn('Cloud sync pull check:', err);
      if (showSpinner) setCloudSyncStatus('error');
    }
  }, [persistPendingSync]);

  // Execute safe Read-Merge-Write single-flight push to Supabase with exponential retry
  const executeCloudPush = useCallback(async (targetState: AppState) => {
    if (!targetState.supabaseConfig.url || !targetState.supabaseConfig.anonKey) return;

    if (isSyncingRef.current) {
      queuedPushRef.current = true;
      return;
    }

    if (retryTimeoutRef.current) {
      clearTimeout(retryTimeoutRef.current);
      retryTimeoutRef.current = null;
    }

    isSyncingRef.current = true;
    queuedPushRef.current = false;
    setCloudSyncStatus('saving');

    const dirtyStudentsSnapshot = new Set(dirtyStudentIdsRef.current);
    const dirtyPeriodsSnapshot = new Set(dirtyPeriodKeysRef.current);
    const forceStructural = hasStructuralEditsRef.current;
    const skipPreMerge = skipPreMergeOnceRef.current;

    try {
      const res = await syncStateToSupabase(targetState, undefined, {
        dirtyStudentIds: dirtyStudentsSnapshot,
        dirtyPeriodKeys: dirtyPeriodsSnapshot,
        forceOverwriteStructural: forceStructural,
        skipPreMerge,
        knownCloudUpdatedAt: skipPreMerge ? undefined : (lastKnownCloudUpdatedAtRef.current || undefined)
      });

      if (res.success) {
        retryCountRef.current = 0;
        if (res.updatedAt) {
          lastKnownCloudUpdatedAtRef.current = res.updatedAt;
        }

        dirtyStudentsSnapshot.forEach(id => dirtyStudentIdsRef.current.delete(id));
        dirtyPeriodsSnapshot.forEach(key => dirtyPeriodKeysRef.current.delete(key));

        if (dirtyStudentIdsRef.current.size === 0 && dirtyPeriodKeysRef.current.size === 0) {
          hasStructuralEditsRef.current = false;
          skipPreMergeOnceRef.current = false;
        }
        persistPendingSync();

        if (res.mergedState) {
          setState(prev => {
            const activeUser = currentUserRef.current;
            const isDocente = activeUser?.role === 'docente';
            const mergedEvaluations = mergeEvaluations(
              res.mergedState!.evaluations || {},
              prev.evaluations || {},
              dirtyStudentIdsRef.current,
              dirtyPeriodKeysRef.current
            );
            const activeDocenteClassroom = isDocente
              ? getTeacherActiveClassroom(activeUser, prev.selectedGrade, prev.selectedSection)
              : null;
            const next: AppState = {
              ...res.mergedState!,
              evaluations: mergedEvaluations,
              selectedGrade: activeDocenteClassroom ? activeDocenteClassroom.grade : prev.selectedGrade,
              selectedSection: activeDocenteClassroom ? activeDocenteClassroom.section : prev.selectedSection,
              supabaseConfig: {
                ...res.mergedState!.supabaseConfig,
                ...prev.supabaseConfig,
                url: prev.supabaseConfig.url || res.mergedState!.supabaseConfig.url,
                anonKey: prev.supabaseConfig.anonKey || res.mergedState!.supabaseConfig.anonKey
              }
            };
            stateRef.current = next;
            saveStateToStorage(next, false);
            return next;
          });
        }

        setLastCloudSyncTime(new Date().toLocaleTimeString());

        if (queuedPushRef.current || hasPendingLocalSyncRef.current) {
          queuedPushRef.current = false;
          isSyncingRef.current = false;
          setTimeout(() => {
            executeCloudPushRef.current?.(stateRef.current);
          }, 150);
          return;
        }

        setCloudSyncStatus('synced');
      } else {
        setCloudSyncStatus('error');
        if (hasPendingLocalSyncRef.current) {
          const delayMs = Math.min(60000, 4000 * Math.pow(2, Math.min(retryCountRef.current, 4)));
          retryCountRef.current += 1;
          retryTimeoutRef.current = setTimeout(() => {
            executeCloudPushRef.current?.(stateRef.current);
          }, delayMs);
        }
      }
    } catch {
      setCloudSyncStatus('error');
      if (hasPendingLocalSyncRef.current) {
        const delayMs = Math.min(60000, 4000 * Math.pow(2, Math.min(retryCountRef.current, 4)));
        retryCountRef.current += 1;
        retryTimeoutRef.current = setTimeout(() => {
          executeCloudPushRef.current?.(stateRef.current);
        }, delayMs);
      }
    } finally {
      isSyncingRef.current = false;
    }
  }, [persistPendingSync]);

  useEffect(() => {
    executeCloudPushRef.current = executeCloudPush;
  }, [executeCloudPush]);

  // Initial pull + lightweight polling every 60s + throttled focus/reconnect/beforeunload guards
  useEffect(() => {
    pullLatestCloudState(true);

    const intervalId = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        if (hasPendingLocalSyncRef.current) {
          executeCloudPushRef.current?.(stateRef.current);
        } else {
          pullLatestCloudState(false);
        }
      }
    }, 60000);

    const handleVisibilityOrFocus = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        if (hasPendingLocalSyncRef.current) {
          executeCloudPushRef.current?.(stateRef.current);
        } else if (Date.now() - lastPullCheckMsRef.current >= 20000) {
          pullLatestCloudState(false);
        }
      }
    };

    const handleOnline = () => {
      if (hasPendingLocalSyncRef.current) {
        executeCloudPushRef.current?.(stateRef.current);
      } else {
        pullLatestCloudState(true);
      }
    };

    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (hasPendingLocalSyncRef.current || isSyncingRef.current) {
        e.preventDefault();
        e.returnValue = '';
      }
    };

    window.addEventListener('focus', handleVisibilityOrFocus);
    window.addEventListener('online', handleOnline);
    window.addEventListener('beforeunload', handleBeforeUnload);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);

    return () => {
      clearInterval(intervalId);
      if (retryTimeoutRef.current) clearTimeout(retryTimeoutRef.current);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    };
  }, [pullLatestCloudState]);

  // 2. Debounced Auto-Save to Supabase ONLY when genuine local edits are queued
  useEffect(() => {
    saveStateToStorage(state, false);

    if (isInitialMount.current) {
      isInitialMount.current = false;
      return;
    }

    if (!hasPendingLocalSyncRef.current) {
      return;
    }

    if (!state.supabaseConfig.url || !state.supabaseConfig.anonKey) return;

    if (autoSaveTimeoutRef.current) {
      clearTimeout(autoSaveTimeoutRef.current);
    }

    setCloudSyncStatus('saving');

    autoSaveTimeoutRef.current = setTimeout(() => {
      executeCloudPush(stateRef.current);
    }, 2500);

    return () => {
      if (autoSaveTimeoutRef.current) {
        clearTimeout(autoSaveTimeoutRef.current);
      }
    };
  }, [state.evaluations, state.students, state.schoolInfo, state.teachers, state.customPhrases, state.users, executeCloudPush]);

  // Manual immediate cloud sync: pushes pending edits if dirty, or pulls latest from cloud
  const handleManualCloudSync = useCallback(async () => {
    if (!stateRef.current.supabaseConfig.url || !stateRef.current.supabaseConfig.anonKey) {
      setIsSettingsOpen(true);
      return;
    }
    if (autoSaveTimeoutRef.current) {
      clearTimeout(autoSaveTimeoutRef.current);
    }
    if (hasPendingLocalSyncRef.current) {
      await executeCloudPush(stateRef.current);
    } else {
      await pullLatestCloudState(true, true);
    }
  }, [executeCloudPush, pullLatestCloudState]);

  // 3. Supabase Maintenance Background Cron Job (twice-weekly lightweight heartbeat)
  const cronTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const executeCronMaintenance = useCallback(async () => {
    const current = stateRef.current;
    if (!current.supabaseConfig.cronEnabled || !current.supabaseConfig.url) return;

    try {
      const { updatedConfig } = await runCronMaintenanceTask(current);
      if (updatedConfig.lastPingAt) {
        saveLastCronPingTime(updatedConfig.lastPingAt);
      }
      setState(prev => ({
        ...prev,
        supabaseConfig: updatedConfig
      }));
    } catch (e) {
      console.error('Error executing Cron Maintenance Task:', e);
    }
  }, []);

  useEffect(() => {
    if (cronTimerRef.current) {
      clearInterval(cronTimerRef.current);
      cronTimerRef.current = null;
    }

    if (state.supabaseConfig.cronEnabled && state.supabaseConfig.url) {
      const intervalMs = getCronIntervalMs(
        state.supabaseConfig.cronFrequency || 'twice_weekly',
        state.supabaseConfig.cronIntervalMinutes || 5040
      );
      const configPingMs = state.supabaseConfig.lastPingAt
        ? new Date(state.supabaseConfig.lastPingAt).getTime()
        : 0;
      const lastPingMs = Math.max(
        Number.isFinite(configPingMs) ? configPingMs : 0,
        getLastCronPingTime()
      );
      const elapsedMs = lastPingMs > 0 ? Date.now() - lastPingMs : Infinity;

      // Only execute immediate cron check if full interval has elapsed across tabs/reloads
      if (elapsedMs >= intervalMs) {
        executeCronMaintenance();
      }
      cronTimerRef.current = setInterval(executeCronMaintenance, intervalMs);
    }

    return () => {
      if (cronTimerRef.current) {
        clearInterval(cronTimerRef.current);
      }
    };
  }, [
    state.supabaseConfig.cronEnabled,
    state.supabaseConfig.cronFrequency,
    state.supabaseConfig.cronIntervalMinutes,
    state.supabaseConfig.cronTask,
    state.supabaseConfig.url,
    executeCronMaintenance
  ]);

  const handleAddCustomPhrase = (newPhrase: CustomPhrase) => {
    markStructuralDirty();
    setState(prev => ({
      ...prev,
      customPhrases: [...(prev.customPhrases || []), newPhrase]
    }));
  };

  // Authentication & Role-Based Access Handlers
  const handleLogin = (user: AppUser) => {
    setCurrentUser(user);
    try {
      localStorage.setItem('minerd_auth_session', JSON.stringify({ id: user.id, email: user.email }));
    } catch (err) {
      console.error('Failed to store auth session:', err);
    }

    if (user.role === 'docente' && user.grade && user.section) {
      setState(prev => ({
        ...prev,
        selectedGrade: user.grade!,
        selectedSection: user.section!
      }));
      setActiveTab('teacher-dashboard');
    } else if (user.role === 'coordinadora') {
      setActiveTab('dashboard');
    } else {
      setActiveTab('dashboard');
    }

    // Immediately pull latest cloud state after login so Admin/Coordinadora/Docente see latest updates
    pullLatestCloudState(true);
  };

  const handleLogout = () => {
    try {
      localStorage.removeItem('minerd_auth_session');
    } catch {}
    setCurrentUser(null);
    setIsProfileOpen(false);
    setIsUserManagerOpen(false);
  };

  const handleUpdatePassword = async (userId: string, newPassword: string): Promise<boolean> => {
    markStructuralDirty();
    setState(prev => {
      const updatedUsers = (prev.users || []).map(u => 
        u.id === userId ? { ...u, password: newPassword } : u
      );
      const nextState = { ...prev, users: updatedUsers };
      saveStateToStorage(nextState);
      return nextState;
    });

    if (currentUser && currentUser.id === userId) {
      setCurrentUser(prev => prev ? { ...prev, password: newPassword } : null);
    }

    return true;
  };

  // Administrator User Management Handlers
  const syncTeachersForDocente = (
    teachers: AppState['teachers'],
    user: AppUser,
    previousName?: string
  ): AppState['teachers'] => {
    const assigned = getUserAssignedClassrooms(user);
    const prevLower = previousName?.trim().toLowerCase();
    const currLower = user.name.trim().toLowerCase();

    // Remove stale teacher entries belonging to this teacher if they are no longer assigned
    const filtered = teachers.filter(t => {
      const tLower = t.name.trim().toLowerCase();
      const belongsToUser = tLower === currLower || (prevLower ? tLower === prevLower : false);
      if (!belongsToUser) return true;
      return assigned.some(c => c.grade === t.grade && c.section.toUpperCase() === t.section.toUpperCase());
    });

    // Ensure every assigned classroom has a Teacher record with this teacher's info
    const result = [...filtered];
    assigned.forEach((c, idx) => {
      const existingIdx = result.findIndex(
        t => t.grade === c.grade && t.section.toUpperCase() === c.section.toUpperCase() && t.name.trim().toLowerCase() === currLower
      );
      if (existingIdx >= 0) {
        result[existingIdx] = {
          ...result[existingIdx],
          name: user.name,
          phone: user.phone || result[existingIdx].phone
        };
      } else {
        result.push({
          id: `t_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
          name: user.name,
          grade: c.grade,
          section: c.section,
          phone: user.phone
        });
      }
    });

    return result;
  };

  const handleCreateUser = (newUser: Omit<AppUser, 'id' | 'createdAt'>) => {
    markStructuralDirty();
    const created: AppUser = {
      ...newUser,
      id: `user_${Date.now()}`,
      createdAt: new Date().toISOString()
    };

    setState(prev => {
      const users = [...(prev.users || []), created];
      const teachers = created.role === 'docente'
        ? syncTeachersForDocente(prev.teachers, created)
        : prev.teachers;

      const nextState = { ...prev, users, teachers };
      saveStateToStorage(nextState);
      return nextState;
    });
  };

  const handleUpdateUser = (updatedUser: AppUser) => {
    markStructuralDirty();
    setState(prev => {
      const previousUser = (prev.users || []).find(u => u.id === updatedUser.id);
      const users = (prev.users || []).map(u => u.id === updatedUser.id ? updatedUser : u);
      const teachers = updatedUser.role === 'docente'
        ? syncTeachersForDocente(prev.teachers, updatedUser, previousUser?.name)
        : prev.teachers;

      const nextState = { ...prev, users, teachers };
      saveStateToStorage(nextState);
      return nextState;
    });

    if (currentUser && currentUser.id === updatedUser.id) {
      setCurrentUser(updatedUser);
    }
  };

  const handleDeleteUser = (userId: string) => {
    markStructuralDirty();
    setState(prev => {
      const users = (prev.users || []).filter(u => u.id !== userId);
      const nextState = { ...prev, users };
      saveStateToStorage(nextState);
      return nextState;
    });
  };

  // Create a new Grade/Section and optionally assign it to an existing docente (supporting multi-classroom teachers)
  const handleCreateSection = (
    grade: GradeLevel,
    section: string,
    teacherUserId?: string,
    teacherNameOverride?: string
  ) => {
    const cleanSection = section.trim().toUpperCase();
    if (!cleanSection) return;

    markStructuralDirty();
    let updatedLoggedInUser: AppUser | null = null;

    setState(prev => {
      let nextUsers = [...(prev.users || [])];
      let nextTeachers = [...prev.teachers];

      const selectedUser = teacherUserId ? nextUsers.find(u => u.id === teacherUserId) : undefined;
      const teacherName = selectedUser?.name || teacherNameOverride?.trim() || '';
      const teacherPhone = selectedUser?.phone;

      if (selectedUser && selectedUser.role === 'docente') {
        const alreadyAssigned = userHasAccessToClassroom(selectedUser, grade, cleanSection);
        if (!alreadyAssigned) {
          const updatedUser: AppUser = selectedUser.grade && selectedUser.section
            ? {
                ...selectedUser,
                extraClassrooms: [
                  ...(selectedUser.extraClassrooms || []),
                  { grade, section: cleanSection }
                ]
              }
            : {
                ...selectedUser,
                grade,
                section: cleanSection
              };
          nextUsers = nextUsers.map(u => u.id === selectedUser.id ? updatedUser : u);
          if (currentUser && currentUser.id === updatedUser.id) {
            updatedLoggedInUser = updatedUser;
          }
        }
      }

      if (teacherName) {
        const existingTeacherIdx = nextTeachers.findIndex(
          t => t.grade === grade && t.section.toUpperCase() === cleanSection
        );
        if (existingTeacherIdx >= 0) {
          nextTeachers[existingTeacherIdx] = {
            ...nextTeachers[existingTeacherIdx],
            name: teacherName,
            phone: teacherPhone || nextTeachers[existingTeacherIdx].phone
          };
        } else {
          nextTeachers.push({
            id: `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            name: teacherName,
            grade,
            section: cleanSection,
            phone: teacherPhone
          });
        }
      }

      const nextState: AppState = {
        ...prev,
        users: nextUsers,
        teachers: nextTeachers,
        selectedGrade: grade,
        selectedSection: cleanSection
      };
      saveStateToStorage(nextState);
      return nextState;
    });

    if (updatedLoggedInUser) {
      setCurrentUser(updatedLoggedInUser);
    }
  };

  // Section & Grade navigation (Strictly locked to assigned classrooms if current user is a docente)
  const handleSelectClassroom = (grade: GradeLevel, section: string) => {
    const cleanSection = section.trim().toUpperCase();
    if (currentUser?.role === 'docente' && !userHasAccessToClassroom(currentUser, grade, cleanSection)) {
      return;
    }
    setState(prev => ({
      ...prev,
      selectedGrade: grade,
      selectedSection: cleanSection
    }));
  };

  const handleGradeChange = (grade: GradeLevel) => {
    if (currentUser?.role === 'docente') {
      const assignedForGrade = getUserAssignedClassrooms(currentUser).filter(c => c.grade === grade);
      if (assignedForGrade.length === 0) return;
      const matchingSection = assignedForGrade.find(c => c.section === state.selectedSection)?.section || assignedForGrade[0].section;
      setState(prev => ({
        ...prev,
        selectedGrade: grade,
        selectedSection: matchingSection
      }));
      return;
    }

    const availableSections = getAvailableSectionsForGrade(state, grade);
    const newSection = availableSections.includes(state.selectedSection)
      ? state.selectedSection
      : (availableSections[0] || 'A');

    setState(prev => ({
      ...prev,
      selectedGrade: grade,
      selectedSection: newSection
    }));
  };

  const handleSectionChange = (section: string) => {
    const cleanSection = section.trim().toUpperCase();
    if (currentUser?.role === 'docente' && !userHasAccessToClassroom(currentUser, state.selectedGrade, cleanSection)) {
      return;
    }
    setState(prev => ({
      ...prev,
      selectedSection: cleanSection
    }));
  };

  const handlePeriodChange = (period: EvaluationPeriod) => {
    setState(prev => ({
      ...prev,
      currentPeriod: period
    }));
  };

  // Evaluation updates with optional targetPeriod (defaults to currentPeriod)
  const handleUpdateScore = (
    studentId: string, 
    indicatorId: string, 
    value: ScoreValue, 
    targetPeriod?: EvaluationPeriod
  ) => {
    const period = targetPeriod || state.currentPeriod;
    markStudentsDirty([studentId], period);
    setState(prev => {
      const studentRec = prev.evaluations[studentId] || buildDefaultStudentEvaluation(
        prev.students.find(s => s.id === studentId)!
      );

      const updatedPeriod = {
        ...studentRec[period],
        scores: {
          ...studentRec[period].scores,
          [indicatorId]: value
        },
        updatedAt: bumpPeriodTimestamp(studentRec[period]?.updatedAt)
      };

      return {
        ...prev,
        evaluations: {
          ...prev.evaluations,
          [studentId]: {
            ...studentRec,
            [period]: updatedPeriod
          }
        }
      };
    });
  };

  const handleBulkUpdateStudent = (studentId: string, value: ScoreValue, targetPeriod?: EvaluationPeriod) => {
    const period = targetPeriod || state.currentPeriod;
    markStudentsDirty([studentId], period);
    setState(prev => {
      const student = prev.students.find(s => s.id === studentId);
      if (!student) return prev;
      const indicators = getIndicatorsByGrade(student.grade);
      const studentRec = prev.evaluations[studentId] || buildDefaultStudentEvaluation(student);

      const newScores = { ...studentRec[period].scores };
      indicators.forEach(ind => {
        newScores[ind.id] = value;
      });

      return {
        ...prev,
        evaluations: {
          ...prev.evaluations,
          [studentId]: {
            ...studentRec,
            [period]: {
              ...studentRec[period],
              scores: newScores,
              updatedAt: bumpPeriodTimestamp(studentRec[period]?.updatedAt)
            }
          }
        }
      };
    });
  };

  const handleBulkUpdateIndicator = (indicatorId: string, value: ScoreValue, targetPeriod?: EvaluationPeriod) => {
    const period = targetPeriod || state.currentPeriod;
    const idsInSection = state.students
      .filter(s => s.grade === state.selectedGrade && s.section === state.selectedSection)
      .map(s => s.id);
    markStudentsDirty(idsInSection, period);

    setState(prev => {
      const studentsInSection = prev.students.filter(
        s => s.grade === prev.selectedGrade && s.section === prev.selectedSection
      );

      const newEvals = { ...prev.evaluations };
      studentsInSection.forEach(st => {
        const studentRec = newEvals[st.id] || buildDefaultStudentEvaluation(st);
        newEvals[st.id] = {
          ...studentRec,
          [period]: {
            ...studentRec[period],
            scores: {
              ...studentRec[period].scores,
              [indicatorId]: value
            },
            updatedAt: bumpPeriodTimestamp(studentRec[period]?.updatedAt)
          }
        };
      });

      return {
        ...prev,
        evaluations: newEvals
      };
    });
  };

  const handleCopyFromPreviousPeriod = (fromPeriod: 'P1' | 'P2') => {
    if (!confirm(`¿Copiar las calificaciones de ${fromPeriod} hacia el período actual (${state.currentPeriod}) para toda la sección ${state.selectedGrade} ${state.selectedSection}?`)) {
      return;
    }
    const idsInSection = state.students
      .filter(s => s.grade === state.selectedGrade && s.section === state.selectedSection)
      .map(s => s.id);
    markStudentsDirty(idsInSection, state.currentPeriod);

    setState(prev => {
      const studentsInSection = prev.students.filter(
        s => s.grade === prev.selectedGrade && s.section === prev.selectedSection
      );

      const newEvals = { ...prev.evaluations };
      studentsInSection.forEach(st => {
        const studentRec = newEvals[st.id];
        if (studentRec && studentRec[fromPeriod]) {
          const fromScores = studentRec[fromPeriod].scores;
          const currentScores = { ...studentRec[prev.currentPeriod].scores };
          
          Object.keys(fromScores).forEach(key => {
            if (fromScores[key] && !currentScores[key]) {
              currentScores[key] = fromScores[key];
            }
          });

          newEvals[st.id] = {
            ...studentRec,
            [prev.currentPeriod]: {
              ...studentRec[prev.currentPeriod],
              scores: currentScores,
              updatedAt: bumpPeriodTimestamp(studentRec[prev.currentPeriod]?.updatedAt)
            }
          };
        }
      });

      return {
        ...prev,
        evaluations: newEvals
      };
    });

    alert(`Calificaciones copiadas exitosamente desde ${fromPeriod}.`);
  };

  const handleUpdateObservations = (
    studentId: string, 
    strengths: string, 
    recommendations: string, 
    targetPeriod?: EvaluationPeriod
  ) => {
    const period = targetPeriod || state.currentPeriod;
    markStudentsDirty([studentId], period);
    setState(prev => {
      const student = prev.students.find(s => s.id === studentId);
      const studentRec = prev.evaluations[studentId] || (student ? buildDefaultStudentEvaluation(student) : null);
      if (!studentRec) return prev;

      return {
        ...prev,
        evaluations: {
          ...prev.evaluations,
          [studentId]: {
            ...studentRec,
            [period]: {
              ...studentRec[period],
              observations: {
                strengths,
                recommendations
              },
              isCompleted: !!(strengths.trim() && recommendations.trim()),
              updatedAt: bumpPeriodTimestamp(studentRec[period]?.updatedAt)
            }
          }
        }
      };
    });
  };

  // Bulk update of observations from CSV or Excel file
  const handleBatchUpdateObservations = (
    updates: Array<{
      studentId: string;
      period: EvaluationPeriod;
      strengths: string;
      recommendations: string;
    }>
  ) => {
    updates.forEach(u => markStudentsDirty([u.studentId], u.period));
    setState(prev => {
      const nextEvals = { ...prev.evaluations };
      updates.forEach(u => {
        const student = prev.students.find(s => s.id === u.studentId);
        const studentRec = nextEvals[u.studentId] || (student ? buildDefaultStudentEvaluation(student) : null);
        if (!studentRec) return;

        nextEvals[u.studentId] = {
          ...studentRec,
          [u.period]: {
            ...studentRec[u.period],
            observations: {
              strengths: u.strengths,
              recommendations: u.recommendations
            },
            isCompleted: !!(u.strengths.trim() && u.recommendations.trim()),
            updatedAt: bumpPeriodTimestamp(studentRec[u.period]?.updatedAt)
          }
        };
      });

      return {
        ...prev,
        evaluations: nextEvals
      };
    });
  };

  const handleUpdateAttendance = (
    studentId: string,
    attendance: {
      diasLaborados: number;
      presentes: number;
      ausenciasJustificadas: number;
      ausenciasInjustificadas: number;
    },
    targetPeriod?: EvaluationPeriod
  ) => {
    const period = targetPeriod || state.currentPeriod;
    markStudentsDirty([studentId], period);
    setState(prev => {
      const student = prev.students.find(s => s.id === studentId);
      const studentRec = prev.evaluations[studentId] || (student ? buildDefaultStudentEvaluation(student) : null);
      if (!studentRec) return prev;

      return {
        ...prev,
        evaluations: {
          ...prev.evaluations,
          [studentId]: {
            ...studentRec,
            [period]: {
              ...studentRec[period],
              attendance,
              updatedAt: bumpPeriodTimestamp(studentRec[period]?.updatedAt)
            }
          }
        }
      };
    });
  };

  // Clean all evaluations
  const handleCleanEvaluations = () => {
    if (confirm('¿Limpiar / Reutilizar el sistema? Esta acción borrará todas las calificaciones y observaciones registradas, dejando las listas de estudiantes y maestras intactas para comenzar un nuevo período o año lectivo en limpio.')) {
      skipPreMergeOnceRef.current = true;
      markStructuralDirty();
      const cleaned = resetEvaluationsOnly(state);
      setState(cleaned);
      saveStateToStorage(cleaned);
      alert('Se han borrado todas las evaluaciones. El sistema está 100% en limpio para el registro oficial de indicadores.');
    }
  };

  // Student CRUD
  const handleAddStudent = (newStudent: Student) => {
    markStructuralDirty();
    markStudentsDirty([newStudent.id]);
    setState(prev => ({
      ...prev,
      students: [...prev.students, newStudent],
      evaluations: {
        ...prev.evaluations,
        [newStudent.id]: buildDefaultStudentEvaluation(newStudent)
      }
    }));
  };

  const handleUpdateStudent = (updatedStudent: Student) => {
    markStructuralDirty();
    setState(prev => ({
      ...prev,
      students: prev.students.map(s => s.id === updatedStudent.id ? updatedStudent : s)
    }));
  };

  const handleDeleteStudent = (studentId: string) => {
    skipPreMergeOnceRef.current = true;
    markStructuralDirty();
    setState(prev => {
      const nextEvals = { ...prev.evaluations };
      delete nextEvals[studentId];
      return {
        ...prev,
        students: prev.students.filter(s => s.id !== studentId),
        evaluations: nextEvals
      };
    });
  };

  // Move Student between sections and grades preserving all evaluations and observations
  const handleMoveStudent = (
    studentId: string,
    targetGrade: GradeLevel,
    targetSection: string,
    newAge?: number,
    options?: { navigateToDestination?: boolean }
  ) => {
    markStructuralDirty();
    markStudentsDirty([studentId]);
    setState(prev => {
      const student = prev.students.find(s => s.id === studentId);
      if (!student) return prev;

      const isGradeChange = student.grade !== targetGrade;
      const oldGrade = student.grade;
      const updatedStudent: Student = {
        ...student,
        grade: targetGrade,
        section: targetSection,
        age: newAge !== undefined ? newAge : student.age
      };

      const studentRec = prev.evaluations[studentId] || buildDefaultStudentEvaluation(student);
      let updatedStudentRec = { ...studentRec };

      if (isGradeChange) {
        const oldIndicators = getIndicatorsByGrade(oldGrade);
        const newIndicators = getIndicatorsByGrade(targetGrade);
        const periods: EvaluationPeriod[] = ['P1', 'P2', 'P3'];

        periods.forEach(p => {
          const periodData = studentRec[p];
          if (!periodData) return;

          const oldCodeMap: Record<string, ScoreValue> = {};
          oldIndicators.forEach(ind => {
            if (periodData.scores[ind.id]) {
              oldCodeMap[ind.code] = periodData.scores[ind.id];
            }
          });

          const newScores: Record<string, ScoreValue> = { ...periodData.scores };
          newIndicators.forEach(newInd => {
            if (oldCodeMap[newInd.code]) {
              newScores[newInd.id] = oldCodeMap[newInd.code];
            } else if (newScores[newInd.id] === undefined) {
              newScores[newInd.id] = '';
            }
          });

          updatedStudentRec[p] = {
            ...periodData,
            scores: newScores,
            observations: {
              strengths: periodData.observations?.strengths || '',
              recommendations: periodData.observations?.recommendations || ''
            },
            attendance: { ...periodData.attendance },
            updatedAt: new Date().toISOString()
          };
        });
      }

      return {
        ...prev,
        students: prev.students.map(s => s.id === studentId ? updatedStudent : s),
        evaluations: {
          ...prev.evaluations,
          [studentId]: updatedStudentRec
        },
        ...(options?.navigateToDestination ? {
          selectedGrade: targetGrade,
          selectedSection: targetSection
        } : {})
      };
    });
  };

  // Batch move students from a section to another classroom
  const handleBatchMoveStudents = (
    studentIds: string[],
    targetGrade: GradeLevel,
    targetSection: string,
    options?: { navigateToDestination?: boolean }
  ) => {
    markStructuralDirty();
    markStudentsDirty(studentIds);
    setState(prev => {
      let nextStudents = [...prev.students];
      let nextEvaluations = { ...prev.evaluations };

      studentIds.forEach(studentId => {
        const student = nextStudents.find(s => s.id === studentId);
        if (!student) return;

        const isGradeChange = student.grade !== targetGrade;
        const oldGrade = student.grade;
        nextStudents = nextStudents.map(s => s.id === studentId ? { ...s, grade: targetGrade, section: targetSection } : s);

        const studentRec = nextEvaluations[studentId] || buildDefaultStudentEvaluation(student);
        let updatedStudentRec = { ...studentRec };

        if (isGradeChange) {
          const oldIndicators = getIndicatorsByGrade(oldGrade);
          const newIndicators = getIndicatorsByGrade(targetGrade);
          const periods: EvaluationPeriod[] = ['P1', 'P2', 'P3'];

          periods.forEach(p => {
            const periodData = studentRec[p];
            if (!periodData) return;

            const oldCodeMap: Record<string, ScoreValue> = {};
            oldIndicators.forEach(ind => {
              if (periodData.scores[ind.id]) {
                oldCodeMap[ind.code] = periodData.scores[ind.id];
              }
            });

            const newScores: Record<string, ScoreValue> = { ...periodData.scores };
            newIndicators.forEach(newInd => {
              if (oldCodeMap[newInd.code]) {
                newScores[newInd.id] = oldCodeMap[newInd.code];
              } else if (newScores[newInd.id] === undefined) {
                newScores[newInd.id] = '';
              }
            });

            updatedStudentRec[p] = {
              ...periodData,
              scores: newScores,
              observations: {
                strengths: periodData.observations?.strengths || '',
                recommendations: periodData.observations?.recommendations || ''
              },
              attendance: { ...periodData.attendance },
              updatedAt: new Date().toISOString()
            };
          });
        }

        nextEvaluations[studentId] = updatedStudentRec;
      });

      return {
        ...prev,
        students: nextStudents,
        evaluations: nextEvaluations,
        ...(options?.navigateToDestination ? {
          selectedGrade: targetGrade,
          selectedSection: targetSection
        } : {})
      };
    });
  };

  const handleResetData = () => {
    skipPreMergeOnceRef.current = true;
    markStructuralDirty();
    const fresh = createFreshState();
    setState(fresh);
    saveStateToStorage(fresh);
    alert('Base de datos restablecida a los datos iniciales oficiales (con 0 evaluaciones).');
  };

  const handleImportJson = (importedState: AppState) => {
    const periods: EvaluationPeriod[] = ['P1', 'P2', 'P3'];
    const importedEvaluations = { ...(importedState.evaluations || {}) };
    const importedStudentIds: string[] = [];

    Object.entries(importedEvaluations).forEach(([studentId, rec]) => {
      if (!rec) return;
      const bumpedRec = { ...rec };
      let hasData = false;
      periods.forEach(p => {
        const pData = rec[p];
        if (!pData) return;
        const hasScores = Object.values(pData.scores || {}).some(v => v !== '');
        const hasObs = !!(pData.observations?.strengths?.trim() || pData.observations?.recommendations?.trim());
        const hasAtt = !!(pData.attendance?.diasLaborados);
        if (hasScores || hasObs || hasAtt) {
          hasData = true;
          dirtyPeriodKeysRef.current.add(`${studentId}|||${p}`);
          bumpedRec[p] = {
            ...pData,
            updatedAt: bumpPeriodTimestamp(pData.updatedAt)
          };
        }
      });
      if (hasData) {
        importedStudentIds.push(studentId);
      }
      importedEvaluations[studentId] = bumpedRec;
    });

    markStructuralDirty();
    markStudentsDirty(importedStudentIds);

    setState(prev => {
      const nextState: AppState = {
        ...prev,
        ...importedState,
        evaluations: importedEvaluations,
        users: importedState.users && importedState.users.length > 0 ? importedState.users : prev.users,
        teachers: importedState.teachers && importedState.teachers.length > 0 ? importedState.teachers : prev.teachers,
        supabaseConfig: {
          ...prev.supabaseConfig,
          ...(importedState.supabaseConfig || {}),
          url: importedState.supabaseConfig?.url || prev.supabaseConfig.url,
          anonKey: importedState.supabaseConfig?.anonKey || prev.supabaseConfig.anonKey,
          tableName: importedState.supabaseConfig?.tableName || prev.supabaseConfig.tableName
        }
      };
      stateRef.current = nextState;
      saveStateToStorage(nextState);
      return nextState;
    });

    setTimeout(() => {
      executeCloudPushRef.current?.(stateRef.current);
    }, 100);
  };

  const handleImportTeacherSectionJson = (
    imported: Partial<AppState>,
    grade: GradeLevel,
    section: string
  ) => {
    const cleanSection = section.trim().toUpperCase();
    const periods: EvaluationPeriod[] = ['P1', 'P2', 'P3'];
    const current = stateRef.current;

    const nextStudents = [...current.students];
    const idSet = new Set(
      nextStudents
        .filter(s => s.grade === grade && s.section.trim().toUpperCase() === cleanSection)
        .map(s => s.id)
    );

    // Merge any missing students from the backup belonging to this classroom
    let addedMissingStudents = false;
    (imported.students || []).forEach(st => {
      if (st && st.grade === grade && st.section.trim().toUpperCase() === cleanSection && !idSet.has(st.id)) {
        nextStudents.push(st);
        idSet.add(st.id);
        addedMissingStudents = true;
      }
    });
    if (addedMissingStudents) {
      hasStructuralEditsRef.current = true;
    }

    // Merge any custom phrases present in backup
    const existingPhraseIds = new Set((current.customPhrases || []).map(p => p.id));
    const mergedPhrases = [...(current.customPhrases || [])];
    (imported.customPhrases || []).forEach(p => {
      if (p?.id && !existingPhraseIds.has(p.id)) {
        mergedPhrases.push(p);
        existingPhraseIds.add(p.id);
      }
    });

    const nextEvaluations = { ...current.evaluations };
    const importedStudentIds: string[] = [];

    Object.entries(imported.evaluations || {}).forEach(([studentId, rec]) => {
      if (!idSet.has(studentId) || !rec) return;

      const existingRec = nextEvaluations[studentId] || buildDefaultStudentEvaluation(
        nextStudents.find(s => s.id === studentId)!
      );
      const updatedRec = { ...existingRec };

      periods.forEach(p => {
        const importedPeriod = rec[p];
        if (!importedPeriod) return;
        const prevPeriod = existingRec[p];
        const hasScores = Object.values(importedPeriod.scores || {}).some(v => v !== '');
        const hasObs = !!(importedPeriod.observations?.strengths?.trim() || importedPeriod.observations?.recommendations?.trim());
        const hasAtt = !!(importedPeriod.attendance?.diasLaborados);

        if (hasScores || hasObs || hasAtt) {
          dirtyPeriodKeysRef.current.add(`${studentId}|||${p}`);
          updatedRec[p] = {
            ...importedPeriod,
            isCompleted: !!(importedPeriod.observations?.strengths?.trim() && importedPeriod.observations?.recommendations?.trim()),
            updatedAt: bumpPeriodTimestamp(prevPeriod?.updatedAt || importedPeriod.updatedAt)
          };
        }
      });

      nextEvaluations[studentId] = updatedRec;
      importedStudentIds.push(studentId);
    });

    const targetIds = importedStudentIds.length > 0 ? importedStudentIds : Array.from(idSet);
    markStudentsDirty(targetIds);

    const nextState: AppState = {
      ...current,
      students: nextStudents,
      customPhrases: mergedPhrases,
      evaluations: nextEvaluations
    };
    stateRef.current = nextState;
    saveStateToStorage(nextState);
    setState(nextState);

    setTimeout(() => {
      executeCloudPushRef.current?.(stateRef.current);
    }, 100);
  };

  // If user is not authenticated, show institutional MINERD Login Screen
  if (!currentUser) {
    return (
      <LoginScreen
        users={state.users || []}
        onLogin={handleLogin}
        schoolName={state.schoolInfo.name}
      />
    );
  }

  return (
    <div className="min-h-screen bg-slate-100/60 text-slate-900 flex flex-col font-sans">
      
      {/* Top Application Header */}
      <Header
        state={state}
        currentUser={currentUser}
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        onGradeChange={handleGradeChange}
        onSectionChange={handleSectionChange}
        onSelectClassroom={handleSelectClassroom}
        onPeriodChange={handlePeriodChange}
        onOpenSettings={() => setIsSettingsOpen(true)}
        onOpenStudentManager={() => setIsStudentManagerOpen(true)}
        onOpenTeacherAccess={() => setIsTeacherAccessOpen(true)}
        onOpenUserManager={() => setIsUserManagerOpen(true)}
        onOpenProfile={() => setIsProfileOpen(true)}
        onLogout={handleLogout}
        onExportExcel={() => {
          const active = getTeacherActiveClassroom(currentUser, state.selectedGrade, state.selectedSection);
          exportSectionSheetToExcel(state, active.grade, active.section, state.currentPeriod);
        }}
        onPrintBulletin={() => window.print()}
        onCleanEvaluations={handleCleanEvaluations}
        onOpenMoveStudent={() => {
          setMoveStudentTargetId(undefined);
          setIsMoveModalOpen(true);
        }}
        onOpenBulkObservations={() => setIsBulkObservationsOpen(true)}
        cloudSyncStatus={cloudSyncStatus}
        pendingSyncCount={pendingSyncCount}
        lastCloudSyncTime={lastCloudSyncTime}
        onManualCloudSync={handleManualCloudSync}
      />

      {/* Main Content Area */}
      <main className="grow p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto w-full">
        
        {/* Teacher Dedicated Dashboard (Warm welcome & pending alerts) */}
        {activeTab === 'teacher-dashboard' && (
          <TeacherDashboard
            state={state}
            currentUser={currentUser}
            onSelectClassroom={handleSelectClassroom}
            onNavigateToMatrix={() => setActiveTab('matrix')}
            onNavigateToObservations={() => setActiveTab('observations')}
            onNavigateToBulletin={(id) => {
              if (id) setTargetStudentForDetails(id);
              setActiveTab('bulletin');
            }}
            onNavigateToReports={() => {
              setReportInitialMode('section');
              setActiveTab('reports');
            }}
            onOpenBackup={() => setIsSettingsOpen(true)}
            onExportExcel={() => {
              const active = getTeacherActiveClassroom(currentUser, state.selectedGrade, state.selectedSection);
              exportSectionSheetToExcel(state, active.grade, active.section, state.currentPeriod);
            }}
          />
        )}

        {/* Landing Page: Portal de Secciones */}
        {activeTab === 'portal' && (
          <SectionPortalLanding
            state={state}
            onEnterSection={(grade, sec) => {
              handleSelectClassroom(grade, sec);
              setActiveTab('matrix');
            }}
            onPrintSectionBulletins={(grade, sec) => {
              handleSelectClassroom(grade, sec);
              setActiveTab('bulletin');
            }}
            onExportSectionExcel={(grade, sec) => {
              exportSectionSheetToExcel(state, grade, sec, state.currentPeriod);
            }}
            onOpenObservations={(grade, sec) => {
              handleSelectClassroom(grade, sec);
              setActiveTab('observations');
            }}
          />
        )}

        {/* Evaluation Matrix */}
        {activeTab === 'matrix' && (
          <EvaluationMatrix
            state={state}
            currentUser={currentUser}
            onUpdateScore={handleUpdateScore}
            onBulkUpdateStudent={handleBulkUpdateStudent}
            onBulkUpdateIndicator={handleBulkUpdateIndicator}
            onCopyFromPreviousPeriod={handleCopyFromPreviousPeriod}
            onUpdateObservations={handleUpdateObservations}
            onUpdateAttendance={handleUpdateAttendance}
            onNavigateToBulletin={(id) => {
              if (id) setTargetStudentForDetails(id);
              setActiveTab('bulletin');
            }}
            onAddCustomPhrase={handleAddCustomPhrase}
            onOpenMoveStudent={(studentId) => {
              setMoveStudentTargetId(studentId);
              setIsMoveModalOpen(true);
            }}
            cloudSyncStatus={cloudSyncStatus}
            pendingSyncCount={pendingSyncCount}
            onManualCloudSync={handleManualCloudSync}
          />
        )}

        {/* Qualitative Observations & Phrase Bank */}
        {activeTab === 'observations' && (
          <QualitativeObservations
            state={state}
            currentUser={currentUser}
            initialStudentId={targetStudentForDetails}
            onUpdateObservations={handleUpdateObservations}
            onUpdateAttendance={handleUpdateAttendance}
            onNavigateToBulletin={(id) => {
              setTargetStudentForDetails(id);
              setActiveTab('bulletin');
            }}
            onAddCustomPhrase={handleAddCustomPhrase}
            onGradeChange={handleGradeChange}
            onSectionChange={handleSectionChange}
            onPeriodChange={handlePeriodChange}
            onOpenBulkObservations={() => setIsBulkObservationsOpen(true)}
          />
        )}

        {/* Official Foldable Report Card View */}
        {activeTab === 'bulletin' && (
          <ReportCardView
            state={state}
            currentUser={currentUser}
            initialStudentId={targetStudentForDetails}
            onSelectStudent={(id) => setTargetStudentForDetails(id)}
          />
        )}

        {/* Executive Dashboard & Pedagogical Supervision */}
        {activeTab === 'dashboard' && (
          <Dashboard
            state={state}
            onSelectSection={(grade, sec) => {
              handleSelectClassroom(grade, sec);
              setActiveTab('matrix');
            }}
            onNavigateToMatrix={() => setActiveTab('matrix')}
            onNavigateToObservations={() => setActiveTab('observations')}
            onNavigateToBulletin={() => setActiveTab('bulletin')}
            onNavigateToReports={(mode) => {
              setReportInitialMode(mode || 'general');
              setActiveTab('reports');
            }}
          />
        )}

        {/* Analytical End-of-Period Reports (Section & General Nivel Inicial) */}
        {activeTab === 'reports' && (
          <AnalyticalReportsView
            state={state}
            currentUser={currentUser}
            initialMode={reportInitialMode}
            onGradeChange={handleGradeChange}
            onSectionChange={handleSectionChange}
            onSelectClassroom={handleSelectClassroom}
            onPeriodChange={handlePeriodChange}
          />
        )}

        {/* Full Matricula Student List */}
        {activeTab === 'students' && (
          <StudentListView
            state={state}
            onSelectStudent={(student) => {
              handleSelectClassroom(student.grade, student.section);
              setTargetStudentForDetails(student.id);
              setActiveTab('matrix');
            }}
            onOpenAddStudent={() => setIsStudentManagerOpen(true)}
            onOpenMoveStudent={(studentId) => {
              setMoveStudentTargetId(studentId || undefined);
              setIsMoveModalOpen(true);
            }}
            onUpdateStudent={handleUpdateStudent}
          />
        )}

      </main>

      {/* Modals */}
      <UserProfileModal
        currentUser={currentUser}
        isOpen={isProfileOpen}
        onClose={() => setIsProfileOpen(false)}
        onUpdatePassword={handleUpdatePassword}
        onLogout={handleLogout}
        schoolName={state.schoolInfo.name}
      />

      {currentUser.role === 'administrador' && (
        <UserManagerModal
          state={state}
          currentUser={currentUser}
          isOpen={isUserManagerOpen}
          onClose={() => setIsUserManagerOpen(false)}
          onCreateUser={handleCreateUser}
          onUpdateUser={handleUpdateUser}
          onDeleteUser={handleDeleteUser}
        />
      )}

      <SchoolSettingsModal
        state={state}
        currentUser={currentUser}
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        onSaveSchoolInfo={(info) => {
          markStructuralDirty();
          setState(prev => ({ ...prev, schoolInfo: info }));
        }}
        onSaveSupabaseConfig={(config) => setState(prev => ({ ...prev, supabaseConfig: config }))}
        onResetData={handleResetData}
        onImportJson={handleImportJson}
        onImportTeacherSectionJson={handleImportTeacherSectionJson}
      />

      <StudentManager
        state={state}
        isOpen={isStudentManagerOpen}
        onClose={() => setIsStudentManagerOpen(false)}
        onAddStudent={handleAddStudent}
        onUpdateStudent={handleUpdateStudent}
        onDeleteStudent={handleDeleteStudent}
        onSelectClassroom={handleSelectClassroom}
        onCreateSection={handleCreateSection}
        onOpenMoveStudent={(studentId) => {
          setMoveStudentTargetId(studentId || undefined);
          setIsMoveModalOpen(true);
        }}
      />

      <TeacherAccessModal
        state={state}
        isOpen={isTeacherAccessOpen}
        onClose={() => setIsTeacherAccessOpen(false)}
        onSelectTeacherSection={(grade, sec) => {
          handleSelectClassroom(grade, sec);
          setActiveTab('matrix');
        }}
      />

      <MoveStudentModal
        state={state}
        isOpen={isMoveModalOpen}
        initialStudentId={moveStudentTargetId}
        onClose={() => {
          setIsMoveModalOpen(false);
          setMoveStudentTargetId(undefined);
        }}
        onMoveStudent={handleMoveStudent}
        onBatchMoveStudents={handleBatchMoveStudents}
      />

      {currentUser.role === 'administrador' && (
        <BulkObservationsModal
          state={state}
          isOpen={isBulkObservationsOpen}
          onClose={() => setIsBulkObservationsOpen(false)}
          onBatchUpdateObservations={handleBatchUpdateObservations}
        />
      )}

    </div>
  );
}
