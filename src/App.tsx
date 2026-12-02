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
  getLastUserEditTime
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

  // Cloud Auto-Sync State & Multi-Device Conflict-Free Refs
  const [cloudSyncStatus, setCloudSyncStatus] = useState<'idle' | 'saving' | 'synced' | 'error'>('synced');
  const [lastCloudSyncTime, setLastCloudSyncTime] = useState<string>('');
  const autoSaveTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const isInitialMount = useRef(true);
  const currentUserRef = useRef<AppUser | null>(currentUser);
  const stateRef = useRef<AppState>(state);
  const dirtyStudentIdsRef = useRef<Set<string>>(new Set());
  const hasStructuralEditsRef = useRef(false);
  const hasPendingLocalSyncRef = useRef(false);
  const skipNextCloudPushRef = useRef(false);
  const skipPreMergeOnceRef = useRef(false);
  const isSyncingRef = useRef(false);

  useEffect(() => {
    currentUserRef.current = currentUser;
  }, [currentUser]);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const markStudentsDirty = useCallback((studentIds: string[]) => {
    markLocalUserEdit();
    studentIds.forEach(id => {
      if (id) dirtyStudentIdsRef.current.add(id);
    });
    hasPendingLocalSyncRef.current = true;
  }, []);

  const markStructuralDirty = useCallback(() => {
    markLocalUserEdit();
    hasStructuralEditsRef.current = true;
    hasPendingLocalSyncRef.current = true;
  }, []);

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

  // 1. Pull latest state from Supabase & merge safely without triggering redundant push-back
  const pullLatestCloudState = useCallback(async (showSpinner: boolean = false) => {
    const cfg = stateRef.current.supabaseConfig;
    const schoolCode = stateRef.current.schoolInfo?.code || '05102';
    if (!cfg.url || !cfg.anonKey || isSyncingRef.current) return;

    try {
      if (showSpinner) setCloudSyncStatus('saving');
      const res = await fetchLatestStateFromSupabase(cfg, schoolCode);
      if (res.success && res.data) {
        const normalizedStudents = (res.data.students || []).map((st: Student) => {
          if (!st.parentName || st.parentName.includes(' / ') || !st.parentName.startsWith('Familia ')) {
            return {
              ...st,
              parentName: extractFamilyName(st.fullName)
            };
          }
          return st;
        });

        skipNextCloudPushRef.current = true;
        setState(prev => {
          const mergedEvaluations = mergeEvaluations(
            res.data!.evaluations || {},
            prev.evaluations || {},
            dirtyStudentIdsRef.current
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

          saveStateToStorage(mergedState, false);
          return mergedState;
        });

        setCloudSyncStatus('synced');
        if (res.updatedAt) {
          setLastCloudSyncTime(new Date(res.updatedAt).toLocaleTimeString());
        }
      } else if (showSpinner) {
        setCloudSyncStatus('synced');
      }
    } catch (err) {
      console.warn('Cloud sync pull check:', err);
      if (showSpinner) setCloudSyncStatus('error');
    }
  }, []);

  // Initial pull + automatic polling every 20s + refresh when returning to tab
  useEffect(() => {
    pullLatestCloudState(true);

    const intervalId = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible' && !hasPendingLocalSyncRef.current) {
        pullLatestCloudState(false);
      }
    }, 20000);

    const handleVisibilityOrFocus = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        if (!hasPendingLocalSyncRef.current) {
          pullLatestCloudState(false);
        }
      }
    };

    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);

    return () => {
      clearInterval(intervalId);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    };
  }, [pullLatestCloudState]);

  // Execute safe Read-Merge-Write push to Supabase
  const executeCloudPush = useCallback(async (targetState: AppState) => {
    if (!targetState.supabaseConfig.url || !targetState.supabaseConfig.anonKey) return;
    isSyncingRef.current = true;
    setCloudSyncStatus('saving');

    const dirtySnapshot = new Set(dirtyStudentIdsRef.current);
    const forceStructural = hasStructuralEditsRef.current;
    const skipPreMerge = skipPreMergeOnceRef.current;

    try {
      const res = await syncStateToSupabase(targetState, undefined, {
        dirtyStudentIds: dirtySnapshot,
        forceOverwriteStructural: forceStructural,
        skipPreMerge
      });

      if (res.success) {
        dirtySnapshot.forEach(id => dirtyStudentIdsRef.current.delete(id));
        if (dirtyStudentIdsRef.current.size === 0) {
          hasPendingLocalSyncRef.current = false;
        }
        hasStructuralEditsRef.current = false;
        skipPreMergeOnceRef.current = false;

        if (res.mergedState) {
          skipNextCloudPushRef.current = true;
          setState(prev => {
            const activeUser = currentUserRef.current;
            const isDocente = activeUser?.role === 'docente';
            const mergedEvaluations = mergeEvaluations(
              res.mergedState!.evaluations || {},
              prev.evaluations || {},
              dirtyStudentIdsRef.current
            );
            const activeDocenteClassroom = isDocente
              ? getTeacherActiveClassroom(activeUser, prev.selectedGrade, prev.selectedSection)
              : null;
            const next: AppState = {
              ...res.mergedState!,
              evaluations: mergedEvaluations,
              selectedGrade: activeDocenteClassroom ? activeDocenteClassroom.grade : prev.selectedGrade,
              selectedSection: activeDocenteClassroom ? activeDocenteClassroom.section : prev.selectedSection
            };
            saveStateToStorage(next, false);
            return next;
          });
        }

        setCloudSyncStatus('synced');
        setLastCloudSyncTime(new Date().toLocaleTimeString());
      } else {
        setCloudSyncStatus('error');
      }
    } catch {
      setCloudSyncStatus('error');
    } finally {
      isSyncingRef.current = false;
    }
  }, []);

  // 2. Debounced Auto-Save to Supabase ONLY when genuine local edits occur
  useEffect(() => {
    saveStateToStorage(state, false);

    if (isInitialMount.current) {
      isInitialMount.current = false;
      return;
    }

    if (skipNextCloudPushRef.current) {
      skipNextCloudPushRef.current = false;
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
    }, 550);

    return () => {
      if (autoSaveTimeoutRef.current) {
        clearTimeout(autoSaveTimeoutRef.current);
      }
    };
  }, [state.evaluations, state.students, state.schoolInfo, state.teachers, state.customPhrases, state.users, executeCloudPush]);

  // Manual immediate cloud sync: pulls latest from cloud if no local pending edits, or merges+pushes if dirty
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
      await pullLatestCloudState(true);
    }
  }, [executeCloudPush, pullLatestCloudState]);

  // 3. Supabase Maintenance Background Cron Job (for prolonged inactivity)
  const cronTimerRef = useRef<NodeJS.Timeout | null>(null);

  const executeCronMaintenance = useCallback(async () => {
    if (!state.supabaseConfig.cronEnabled || !state.supabaseConfig.url) return;
    
    try {
      const { updatedConfig } = await runCronMaintenanceTask(state);
      setState(prev => ({
        ...prev,
        supabaseConfig: updatedConfig
      }));
    } catch (e) {
      console.error('Error executing Cron Maintenance Task:', e);
    }
  }, [state]);

  useEffect(() => {
    if (cronTimerRef.current) {
      clearInterval(cronTimerRef.current);
      cronTimerRef.current = null;
    }

    if (state.supabaseConfig.cronEnabled && state.supabaseConfig.url) {
      const intervalMs = getCronIntervalMs(
        state.supabaseConfig.cronFrequency || 'daily',
        state.supabaseConfig.cronIntervalMinutes || 1440
      );
      // Run initial check
      executeCronMaintenance();
      // Setup scheduled cron interval (daily)
      cronTimerRef.current = setInterval(executeCronMaintenance, intervalMs);
    }

    return () => {
      if (cronTimerRef.current) {
        clearInterval(cronTimerRef.current);
      }
    };
  }, [state.supabaseConfig.cronEnabled, state.supabaseConfig.cronFrequency, state.supabaseConfig.cronIntervalMinutes, state.supabaseConfig.url, executeCronMaintenance]);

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
    markStudentsDirty([studentId]);
    const period = targetPeriod || state.currentPeriod;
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
        updatedAt: new Date().toISOString()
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
    markStudentsDirty([studentId]);
    const period = targetPeriod || state.currentPeriod;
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
              updatedAt: new Date().toISOString()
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
    markStudentsDirty(idsInSection);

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
            updatedAt: new Date().toISOString()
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
    markStudentsDirty(idsInSection);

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
              updatedAt: new Date().toISOString()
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
    markStudentsDirty([studentId]);
    const period = targetPeriod || state.currentPeriod;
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
              updatedAt: new Date().toISOString()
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
    markStudentsDirty(updates.map(u => u.studentId));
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
            updatedAt: new Date().toISOString()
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
    markStudentsDirty([studentId]);
    const period = targetPeriod || state.currentPeriod;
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
              updatedAt: new Date().toISOString()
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
    skipPreMergeOnceRef.current = true;
    markStructuralDirty();
    setState(importedState);
    saveStateToStorage(importedState);
  };

  const handleImportTeacherSectionJson = (
    imported: Partial<AppState>,
    grade: GradeLevel,
    section: string
  ) => {
    const sectionStudentIds = state.students
      .filter(s => s.grade === grade && s.section === section)
      .map(s => s.id);
    markStudentsDirty(sectionStudentIds);

    setState(prev => {
      const idSet = new Set(
        prev.students
          .filter(s => s.grade === grade && s.section === section)
          .map(s => s.id)
      );

      const nextEvaluations = { ...prev.evaluations };
      Object.entries(imported.evaluations || {}).forEach(([studentId, rec]) => {
        if (idSet.has(studentId) && rec) {
          nextEvaluations[studentId] = rec;
        }
      });

      const nextState: AppState = {
        ...prev,
        evaluations: nextEvaluations
      };
      saveStateToStorage(nextState);
      return nextState;
    });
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
