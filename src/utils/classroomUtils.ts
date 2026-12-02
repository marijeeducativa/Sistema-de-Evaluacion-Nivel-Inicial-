import { AppState, AppUser, ClassroomAssignment, GradeLevel } from '../types';

export const ALL_GRADE_LEVELS: GradeLevel[] = [
  'Párvulo I',
  'Párvulo II',
  'Párvulo III',
  'Prekínder',
  'Kínder',
  'Preprimario'
];

export const MAIN_GRADE_LEVELS: GradeLevel[] = [
  'Párvulo III',
  'Prekínder',
  'Kínder',
  'Preprimario'
];

export function getGradeLabelWithAge(grade: GradeLevel): string {
  switch (grade) {
    case 'Párvulo I':
      return 'Párvulo I (1 año)';
    case 'Párvulo II':
      return 'Párvulo II (1-2 años)';
    case 'Párvulo III':
      return 'Párvulo III (2 años)';
    case 'Prekínder':
      return 'Prekínder (3 años)';
    case 'Kínder':
      return 'Kínder (4 años)';
    case 'Preprimario':
      return 'Preprimario (5 años)';
    default:
      return grade;
  }
}

export function getGradeShortLabel(grade: GradeLevel): string {
  switch (grade) {
    case 'Párvulo I':
      return 'Párv. I';
    case 'Párvulo II':
      return 'Párv. II';
    case 'Párvulo III':
      return 'Párv. III';
    case 'Prekínder':
      return 'Prek';
    case 'Kínder':
      return 'Kínd';
    case 'Preprimario':
      return 'Prep';
    default:
      return grade;
  }
}

export function getDefaultAgeForGrade(grade: GradeLevel): number {
  switch (grade) {
    case 'Párvulo I':
      return 1;
    case 'Párvulo II':
      return 2;
    case 'Párvulo III':
      return 2;
    case 'Prekínder':
      return 3;
    case 'Kínder':
      return 4;
    case 'Preprimario':
      return 5;
    default:
      return 3;
  }
}

export function getUserAssignedClassrooms(user: AppUser | null | undefined): ClassroomAssignment[] {
  if (!user || user.role !== 'docente') return [];
  const list: ClassroomAssignment[] = [];
  const seen = new Set<string>();

  const pushUnique = (grade?: GradeLevel, section?: string) => {
    if (!grade || !section) return;
    const normSec = section.trim().toUpperCase();
    if (!normSec) return;
    const key = `${grade}|||${normSec}`;
    if (!seen.has(key)) {
      seen.add(key);
      list.push({ grade, section: normSec });
    }
  };

  pushUnique(user.grade, user.section);
  (user.extraClassrooms || []).forEach(c => pushUnique(c.grade, c.section));
  return list;
}

export function userHasAccessToClassroom(
  user: AppUser | null | undefined,
  grade: GradeLevel,
  section: string
): boolean {
  if (!user) return false;
  if (user.role === 'administrador' || user.role === 'coordinadora') return true;
  const normSec = section.trim().toUpperCase();
  return getUserAssignedClassrooms(user).some(c => c.grade === grade && c.section === normSec);
}

export function getTeacherActiveClassroom(
  user: AppUser | null | undefined,
  selectedGrade: GradeLevel,
  selectedSection: string
): ClassroomAssignment {
  if (user?.role === 'docente') {
    const assigned = getUserAssignedClassrooms(user);
    const normSec = selectedSection.trim().toUpperCase();
    const match = assigned.find(c => c.grade === selectedGrade && c.section === normSec);
    if (match) return match;
    if (assigned.length > 0) return assigned[0];
  }
  return { grade: selectedGrade, section: selectedSection };
}

export function sortClassrooms<T extends { grade: GradeLevel; section: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const gA = ALL_GRADE_LEVELS.indexOf(a.grade);
    const gB = ALL_GRADE_LEVELS.indexOf(b.grade);
    if (gA !== gB) return gA - gB;
    return a.section.localeCompare(b.section);
  });
}

export function getAllActiveClassrooms(state: AppState): ClassroomAssignment[] {
  const map = new Map<string, ClassroomAssignment>();

  const add = (grade?: GradeLevel, section?: string) => {
    if (!grade || !section) return;
    const normSec = section.trim().toUpperCase();
    if (!normSec) return;
    const key = `${grade}|||${normSec}`;
    if (!map.has(key)) {
      map.set(key, { grade, section: normSec });
    }
  };

  state.students.forEach(s => add(s.grade, s.section));
  state.teachers.forEach(t => add(t.grade, t.section));
  (state.users || []).forEach(u => {
    if (u.role === 'docente') {
      add(u.grade, u.section);
      (u.extraClassrooms || []).forEach(c => add(c.grade, c.section));
    }
  });

  return sortClassrooms(Array.from(map.values()));
}

export function getAvailableGrades(state: AppState): GradeLevel[] {
  const active = new Set<GradeLevel>(['Prekínder', 'Kínder', 'Preprimario']);
  getAllActiveClassrooms(state).forEach(c => active.add(c.grade));
  return ALL_GRADE_LEVELS.filter(g => active.has(g));
}

export function getAvailableSectionsForGrade(state: AppState, grade: GradeLevel): string[] {
  const sections = new Set<string>();
  state.students.filter(s => s.grade === grade).forEach(s => sections.add(s.section.trim().toUpperCase()));
  state.teachers.filter(t => t.grade === grade).forEach(t => sections.add(t.section.trim().toUpperCase()));
  (state.users || []).forEach(u => {
    if (u.role !== 'docente') return;
    if (u.grade === grade && u.section) sections.add(u.section.trim().toUpperCase());
    (u.extraClassrooms || []).forEach(c => {
      if (c.grade === grade && c.section) sections.add(c.section.trim().toUpperCase());
    });
  });

  if (sections.size === 0) {
    sections.add('A');
  }

  return Array.from(sections).sort();
}
