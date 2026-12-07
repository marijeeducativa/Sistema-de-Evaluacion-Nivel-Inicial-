import React, { useState, useEffect } from 'react';
import { AppState, Student, GradeLevel } from '../types';
import {
  UserPlus,
  X,
  Save,
  Trash2,
  Edit3,
  GraduationCap,
  ArrowRightLeft,
  Sparkles,
  PlusCircle,
  CheckCircle2,
  School,
  AlertTriangle,
  UserCheck
} from 'lucide-react';
import { extractFamilyName, getStudentFamilyName } from '../utils/familyName';
import { detectOrphanEvaluations, OrphanEvaluationInfo } from '../services/storage';
import {
  ALL_GRADE_LEVELS,
  getAllActiveClassrooms,
  getDefaultAgeForGrade,
  getGradeLabelWithAge,
  getGradeShortLabel
} from '../utils/classroomUtils';

interface StudentManagerProps {
  state: AppState;
  isOpen: boolean;
  onClose: () => void;
  onAddStudent: (student: Student) => void;
  onUpdateStudent: (student: Student) => void;
  onDeleteStudent: (studentId: string) => void;
  onRestoreOrphanStudent?: (student: Student) => void;
  onOpenMoveStudent?: (studentId?: string) => void;
  onSelectClassroom?: (grade: GradeLevel, section: string) => void;
  onCreateSection?: (
    grade: GradeLevel,
    section: string,
    teacherUserId?: string,
    teacherNameOverride?: string
  ) => void;
}

export const StudentManager: React.FC<StudentManagerProps> = ({
  state,
  isOpen,
  onClose,
  onAddStudent,
  onUpdateStudent,
  onDeleteStudent,
  onRestoreOrphanStudent,
  onOpenMoveStudent,
  onSelectClassroom,
  onCreateSection
}) => {
  const [isAdding, setIsAdding] = useState(false);
  const [editingStudent, setEditingStudent] = useState<Student | null>(null);

  const [fullName, setFullName] = useState('');
  const [age, setAge] = useState<number>(getDefaultAgeForGrade(state.selectedGrade));
  const [gender, setGender] = useState<'M' | 'F'>('M');
  const [parentName, setParentName] = useState('');

  // Create new section / classroom panel state
  const [isCreatingSection, setIsCreatingSection] = useState(false);
  const [newSectionGrade, setNewSectionGrade] = useState<GradeLevel>('Párvulo III');
  const [newSectionLetter, setNewSectionLetter] = useState('A');
  const [selectedTeacherUserId, setSelectedTeacherUserId] = useState<string>('');
  const [customTeacherName, setCustomTeacherName] = useState('');
  const [sectionCreatedNotice, setSectionCreatedNotice] = useState<string | null>(null);

  // Orphan evaluation recovery drafts
  const [orphanDrafts, setOrphanDrafts] = useState<Record<string, {
    fullName: string;
    grade: GradeLevel;
    section: string;
    age: number;
    gender: 'M' | 'F';
  }>>({});
  const [restoredNotice, setRestoredNotice] = useState<string | null>(null);

  useEffect(() => {
    setAge(getDefaultAgeForGrade(state.selectedGrade));
  }, [state.selectedGrade]);

  if (!isOpen) return null;

  const orphanEvaluations = detectOrphanEvaluations(state.students, state.evaluations);

  const getOrphanDraft = (orphan: OrphanEvaluationInfo) => {
    return orphanDrafts[orphan.studentId] || {
      fullName: '',
      grade: orphan.inferredGrade,
      section: 'A',
      age: getDefaultAgeForGrade(orphan.inferredGrade),
      gender: 'M' as const
    };
  };

  const updateOrphanDraft = (
    orphan: OrphanEvaluationInfo,
    patch: Partial<{ fullName: string; grade: GradeLevel; section: string; age: number; gender: 'M' | 'F' }>
  ) => {
    const current = getOrphanDraft(orphan);
    setOrphanDrafts(prev => ({
      ...prev,
      [orphan.studentId]: {
        ...current,
        ...patch
      }
    }));
  };

  const handleRestoreOrphan = (orphan: OrphanEvaluationInfo) => {
    if (!onRestoreOrphanStudent) return;
    const draft = getOrphanDraft(orphan);
    const trimmedName = draft.fullName.trim();
    if (!trimmedName) {
      alert('Escriba el nombre completo del estudiante para vincular esta evaluación.');
      return;
    }
    const cleanSection = (draft.section || 'A').trim().toUpperCase();
    const restored: Student = {
      id: orphan.studentId,
      fullName: trimmedName,
      age: draft.age || getDefaultAgeForGrade(draft.grade),
      grade: draft.grade,
      section: cleanSection,
      gender: draft.gender,
      parentName: extractFamilyName(trimmedName),
      createdAt: orphan.lastUpdatedAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      schoolCode: state.schoolInfo.code,
      schoolName: state.schoolInfo.name
    };
    onRestoreOrphanStudent(restored);
    const totalIndicators = orphan.p1Count + orphan.p2Count + orphan.p3Count;
    setRestoredNotice(
      `Estudiante "${trimmedName}" restaurado en ${draft.grade} "${cleanSection}" con ${totalIndicators} indicador(es) evaluado(s) intacto(s).`
    );
  };

  const activeClassrooms = getAllActiveClassrooms(state);
  const docenteUsers = (state.users || []).filter(u => u.role === 'docente');

  const currentSectionStudents = state.students
    .filter(s => s.grade === state.selectedGrade && s.section === state.selectedSection)
    .sort((a, b) => a.fullName.localeCompare(b.fullName));

  const currentTeacher = state.teachers.find(
    t => t.grade === state.selectedGrade && t.section.toUpperCase() === state.selectedSection.toUpperCase()
  );

  const handleStartAdd = () => {
    setIsAdding(true);
    setIsCreatingSection(false);
    setEditingStudent(null);
    setFullName('');
    setAge(getDefaultAgeForGrade(state.selectedGrade));
    setGender('M');
    setParentName('');
  };

  const handleStartEdit = (student: Student) => {
    setEditingStudent(student);
    setIsAdding(false);
    setIsCreatingSection(false);
    setFullName(student.fullName);
    setAge(student.age);
    setGender(student.gender || 'M');
    setParentName(getStudentFamilyName(student));
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    if (!fullName.trim()) {
      alert('Por favor ingrese el nombre completo del estudiante.');
      return;
    }

    const finalFamilyName = parentName.trim() || extractFamilyName(fullName.trim());

    if (editingStudent) {
      const updated: Student = {
        ...editingStudent,
        fullName: fullName.trim(),
        age,
        gender,
        parentName: finalFamilyName
      };
      onUpdateStudent(updated);
      setEditingStudent(null);
    } else {
      const newStudent: Student = {
        id: `std-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        fullName: fullName.trim(),
        age,
        grade: state.selectedGrade,
        section: state.selectedSection,
        gender,
        parentName: finalFamilyName,
        createdAt: new Date().toISOString(),
        schoolCode: state.schoolInfo.code,
        schoolName: state.schoolInfo.name
      };
      onAddStudent(newStudent);
      setIsAdding(false);
    }

    setFullName('');
    setParentName('');
  };

  const handleCreateSectionSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanLetter = newSectionLetter.trim().toUpperCase();
    if (!cleanLetter) {
      alert('Especifique la letra o nombre de la sección (ej. A, B, C).');
      return;
    }

    if (onCreateSection) {
      onCreateSection(
        newSectionGrade,
        cleanLetter,
        selectedTeacherUserId === '__manual__' ? undefined : (selectedTeacherUserId || undefined),
        selectedTeacherUserId === '__manual__' ? customTeacherName : undefined
      );
    }

    const assignedTeacher = selectedTeacherUserId && selectedTeacherUserId !== '__manual__'
      ? docenteUsers.find(u => u.id === selectedTeacherUserId)?.name
      : customTeacherName.trim();

    setSectionCreatedNotice(
      `Sección ${newSectionGrade} "${cleanLetter}" creada${assignedTeacher ? ` y asignada a ${assignedTeacher}` : ''}. Ya puede inscribir niños nuevos o mover estudiantes desde otra sección.`
    );
    setIsCreatingSection(false);
    setNewSectionLetter('A');
    setCustomTeacherName('');
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white rounded-xl shadow-2xl max-w-3xl w-full overflow-hidden border border-slate-200 max-h-[88vh] flex flex-col">

        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between bg-slate-50">
          <div className="flex items-center gap-2.5">
            <div className="p-2 bg-teal-800 text-white rounded-lg">
              <GraduationCap className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-900">
                Gestión de Matrícula y Secciones · {state.selectedGrade} (Sección {state.selectedSection})
              </h2>
              <p className="text-xs text-slate-500">
                {currentSectionStudents.length} estudiantes inscritos
                {currentTeacher ? ` · Docente: ${currentTeacher.name}` : ' · Sin docente asignada aún'}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg hover:bg-slate-200 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content */}
        <div className="p-6 overflow-y-auto space-y-5 text-xs text-slate-800 flex-grow">

          {/* Classroom Switcher & New Section Action Bar */}
          <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-2 flex-wrap">
              <School className="w-4 h-4 text-teal-800 shrink-0" />
              <span className="font-bold text-slate-700">Aula activa:</span>
              {onSelectClassroom ? (
                <select
                  value={`${state.selectedGrade}|||${state.selectedSection}`}
                  onChange={(e) => {
                    const [g, s] = e.target.value.split('|||');
                    onSelectClassroom(g as GradeLevel, s);
                    setSectionCreatedNotice(null);
                  }}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white font-bold text-slate-900 focus:outline-hidden focus:border-teal-700"
                >
                  {activeClassrooms.map(c => {
                    const count = state.students.filter(st => st.grade === c.grade && st.section === c.section).length;
                    return (
                      <option key={`${c.grade}-${c.section}`} value={`${c.grade}|||${c.section}`}>
                        {getGradeShortLabel(c.grade)} · Sec. {c.section} ({count} est.)
                      </option>
                    );
                  })}
                </select>
              ) : (
                <span className="font-bold text-teal-900">{state.selectedGrade} "{state.selectedSection}"</span>
              )}
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              {onCreateSection && (
                <button
                  type="button"
                  onClick={() => {
                    setIsCreatingSection(!isCreatingSection);
                    setIsAdding(false);
                    setEditingStudent(null);
                  }}
                  className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded-lg font-bold flex items-center gap-1.5 transition-colors shadow-xs"
                >
                  <PlusCircle className="w-4 h-4" />
                  <span>{isCreatingSection ? 'Cerrar Formulario' : '+ Crear Nueva Sección / Aula'}</span>
                </button>
              )}

              {onOpenMoveStudent && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenMoveStudent();
                  }}
                  className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg font-bold flex items-center gap-1.5 transition-colors shadow-xs"
                >
                  <ArrowRightLeft className="w-4 h-4" />
                  <span>Mover Estudiantes</span>
                </button>
              )}
            </div>
          </div>

          {/* Restored Orphan Student Confirmation */}
          {restoredNotice && (
            <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-xl flex items-start gap-2 text-emerald-900">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              <span className="font-medium leading-relaxed">{restoredNotice}</span>
            </div>
          )}

          {/* Orphan Evaluations Recovery Banner */}
          {orphanEvaluations.length > 0 && onRestoreOrphanStudent && (
            <div className="p-4 bg-amber-50 border border-amber-300 rounded-xl space-y-3">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
                <div>
                  <h3 className="font-extrabold text-amber-950 text-xs">
                    Evaluaciones en la nube sin ficha de estudiante ({orphanEvaluations.length})
                  </h3>
                  <p className="text-[11px] text-amber-900/90 mt-0.5 leading-relaxed">
                    Se detectaron evaluaciones guardadas en la nube cuyos datos de matrícula fueron omitidos por otra sincronización. Ingrese el nombre del estudiante para vincular su ficha y recuperar sus indicadores evaluados sin perder nada.
                  </p>
                </div>
              </div>

              <div className="space-y-2.5">
                {orphanEvaluations.map((orphan, idx) => {
                  const draft = getOrphanDraft(orphan);
                  const periodParts: string[] = [];
                  if (orphan.p1Count > 0) periodParts.push(`P1: ${orphan.p1Count} ind.`);
                  if (orphan.p2Count > 0) periodParts.push(`P2: ${orphan.p2Count} ind.`);
                  if (orphan.p3Count > 0) periodParts.push(`P3: ${orphan.p3Count} ind.`);
                  if (orphan.hasObservations) periodParts.push('Con observaciones');

                  return (
                    <div
                      key={orphan.studentId}
                      className="p-3 bg-white border border-amber-200 rounded-lg space-y-2 shadow-2xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                        <span className="font-bold text-slate-800">
                          Registro #{idx + 1} · Grado detectado: <span className="text-amber-800">{orphan.inferredGrade}</span>
                        </span>
                        <div className="flex flex-wrap items-center gap-2 text-slate-600">
                          <span className="px-2 py-0.5 bg-amber-100 text-amber-900 font-bold rounded">
                            {periodParts.join(' · ')}
                          </span>
                          {orphan.lastUpdatedAt && (
                            <span>Guardado: {new Date(orphan.lastUpdatedAt).toLocaleString()}</span>
                          )}
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-end">
                        <div className="sm:col-span-5">
                          <label className="block text-[10px] font-bold text-slate-600 mb-0.5">
                            Nombre completo del estudiante *
                          </label>
                          <input
                            type="text"
                            value={draft.fullName}
                            onChange={(e) => updateOrphanDraft(orphan, { fullName: e.target.value })}
                            placeholder="Apellidos y Nombres"
                            className="w-full p-1.5 border border-slate-300 rounded bg-white font-medium focus:border-amber-600 focus:outline-hidden"
                          />
                        </div>
                        <div className="sm:col-span-3">
                          <label className="block text-[10px] font-bold text-slate-600 mb-0.5">Grado</label>
                          <select
                            value={draft.grade}
                            onChange={(e) => {
                              const nextG = e.target.value as GradeLevel;
                              updateOrphanDraft(orphan, { grade: nextG, age: getDefaultAgeForGrade(nextG) });
                            }}
                            className="w-full p-1.5 border border-slate-300 rounded bg-white font-semibold"
                          >
                            {ALL_GRADE_LEVELS.map(g => (
                              <option key={g} value={g}>{g}</option>
                            ))}
                          </select>
                        </div>
                        <div className="sm:col-span-1">
                          <label className="block text-[10px] font-bold text-slate-600 mb-0.5">Sec.</label>
                          <input
                            type="text"
                            maxLength={4}
                            value={draft.section}
                            onChange={(e) => updateOrphanDraft(orphan, { section: e.target.value.toUpperCase() })}
                            className="w-full p-1.5 border border-slate-300 rounded bg-white font-bold uppercase text-center"
                          />
                        </div>
                        <div className="sm:col-span-1">
                          <label className="block text-[10px] font-bold text-slate-600 mb-0.5">Sexo</label>
                          <select
                            value={draft.gender}
                            onChange={(e) => updateOrphanDraft(orphan, { gender: e.target.value as 'M' | 'F' })}
                            className="w-full p-1.5 border border-slate-300 rounded bg-white font-medium"
                          >
                            <option value="M">M</option>
                            <option value="F">F</option>
                          </select>
                        </div>
                        <div className="sm:col-span-2">
                          <button
                            type="button"
                            onClick={() => handleRestoreOrphan(orphan)}
                            className="w-full px-2.5 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded font-bold flex items-center justify-center gap-1 transition-colors"
                          >
                            <UserCheck className="w-3.5 h-3.5" />
                            <span>Restaurar</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Section Created Success Notice */}
          {sectionCreatedNotice && (
            <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-start gap-2 text-emerald-900">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                <span className="font-medium leading-relaxed">{sectionCreatedNotice}</span>
              </div>
              {onOpenMoveStudent && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenMoveStudent();
                  }}
                  className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg font-bold whitespace-nowrap flex items-center gap-1.5 shrink-0"
                >
                  <ArrowRightLeft className="w-3.5 h-3.5" />
                  <span>Mover niños aquí ahora</span>
                </button>
              )}
            </div>
          )}

          {/* Create New Section Form */}
          {isCreatingSection && onCreateSection && (
            <form onSubmit={handleCreateSectionSubmit} className="p-4 bg-amber-50/70 border border-amber-300 rounded-xl space-y-3.5">
              <div>
                <h3 className="font-extrabold text-amber-950 text-xs flex items-center gap-1.5">
                  <PlusCircle className="w-4 h-4 text-amber-700" />
                  <span>Crear Nueva Sección o Grado (ej. Párvulo III · Sección A)</span>
                </h3>
                <p className="text-[11px] text-amber-900/80 mt-0.5">
                  Si una maestra atiende estudiantes de otro grado dentro de su grupo (ej. niños de Párvulo III en Prekínder A), cree la sección aquí y asígnela a la misma maestra para evaluarlos con sus indicadores oficiales MINERD.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 mb-1">Grado / Ciclo *</label>
                  <select
                    value={newSectionGrade}
                    onChange={(e) => setNewSectionGrade(e.target.value as GradeLevel)}
                    className="w-full p-2 border border-slate-300 rounded-lg bg-white font-bold text-slate-900 focus:border-amber-600 focus:outline-hidden"
                  >
                    {ALL_GRADE_LEVELS.map(g => (
                      <option key={g} value={g}>
                        {getGradeLabelWithAge(g)}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-bold text-slate-700 mb-1">Sección *</label>
                  <input
                    type="text"
                    required
                    maxLength={10}
                    value={newSectionLetter}
                    onChange={(e) => setNewSectionLetter(e.target.value.toUpperCase())}
                    placeholder="Ej. A, B, C..."
                    className="w-full p-2 border border-slate-300 rounded-lg bg-white font-bold uppercase focus:border-amber-600 focus:outline-hidden"
                  />
                </div>

                <div>
                  <label className="block font-bold text-slate-700 mb-1">Asignar a Docente Titular</label>
                  <select
                    value={selectedTeacherUserId}
                    onChange={(e) => setSelectedTeacherUserId(e.target.value)}
                    className="w-full p-2 border border-slate-300 rounded-lg bg-white font-semibold text-slate-900 focus:border-amber-600 focus:outline-hidden"
                  >
                    <option value="">-- Seleccionar Docente --</option>
                    {docenteUsers.map(u => (
                      <option key={u.id} value={u.id}>
                        {u.name} ({u.grade ? `${getGradeShortLabel(u.grade)} "${u.section}"` : 'Docente'})
                      </option>
                    ))}
                    <option value="__manual__">Otra maestra (escribir nombre)...</option>
                  </select>
                </div>

                {selectedTeacherUserId === '__manual__' && (
                  <div className="sm:col-span-3">
                    <label className="block font-bold text-slate-700 mb-1">Nombre de la Docente</label>
                    <input
                      type="text"
                      value={customTeacherName}
                      onChange={(e) => setCustomTeacherName(e.target.value)}
                      placeholder="Ej. Lissette Moreno"
                      className="w-full p-2 border border-slate-300 rounded-lg bg-white font-medium focus:border-amber-600 focus:outline-hidden"
                    />
                  </div>
                )}
              </div>

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setIsCreatingSection(false)}
                  className="px-3 py-1.5 border border-slate-300 rounded-lg font-semibold text-slate-700 hover:bg-slate-100"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="px-4 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded-lg font-bold flex items-center gap-1.5 shadow-xs"
                >
                  <Save className="w-4 h-4" />
                  <span>Crear Sección {newSectionGrade} "{newSectionLetter || 'A'}"</span>
                </button>
              </div>
            </form>
          )}

          {/* Add / Edit Form */}
          {(isAdding || editingStudent) ? (
            <form onSubmit={handleSave} className="p-4 bg-slate-50 border border-slate-300 rounded-lg space-y-3">
              <h3 className="font-bold text-slate-900 text-xs">
                {editingStudent ? 'Editar Datos del Estudiante' : `Inscribir Nuevo Estudiante en ${state.selectedGrade} "${state.selectedSection}"`}
              </h3>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="sm:col-span-2">
                  <label className="block font-semibold text-slate-700 mb-1">Nombre Completo (Apellidos y Nombres)</label>
                  <input
                    type="text"
                    required
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder="Ej. POLANCO DE LOS SANTOS, CARLA MARIE"
                    className="w-full p-2 border border-slate-300 rounded bg-white font-medium focus:border-teal-700 focus:outline-hidden"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Edad en Años</label>
                  <input
                    type="number"
                    min={1}
                    max={6}
                    value={age}
                    onChange={(e) => setAge(parseInt(e.target.value) || 0)}
                    className="w-full p-2 border border-slate-300 rounded bg-white font-medium focus:border-teal-700 focus:outline-hidden"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Sexo</label>
                  <select
                    value={gender}
                    onChange={(e) => setGender(e.target.value as 'M' | 'F')}
                    className="w-full p-2 border border-slate-300 rounded bg-white font-medium focus:border-teal-700 focus:outline-hidden"
                  >
                    <option value="M">Masculino (M)</option>
                    <option value="F">Femenino (F)</option>
                  </select>
                </div>

                <div className="sm:col-span-2">
                  <div className="flex items-center justify-between mb-1">
                    <label className="block font-semibold text-slate-700">Familia (Apellidos)</label>
                    {fullName.trim() && (
                      <button
                        type="button"
                        onClick={() => setParentName(extractFamilyName(fullName.trim()))}
                        className="text-[11px] text-teal-700 hover:text-teal-900 font-semibold flex items-center gap-1 cursor-pointer"
                      >
                        <Sparkles className="w-3 h-3" />
                        <span>Sugerir: {extractFamilyName(fullName.trim())}</span>
                      </button>
                    )}
                  </div>
                  <input
                    type="text"
                    value={parentName}
                    onChange={(e) => setParentName(e.target.value)}
                    placeholder="Ej. Familia Jacobo Peña"
                    className="w-full p-2 border border-slate-300 rounded bg-white font-medium focus:border-teal-700 focus:outline-hidden"
                  />
                  <p className="text-[11px] text-slate-500 mt-1">
                    Coloque "Familia" seguido de los dos apellidos (ej. Familia Jacobo Peña) para evitar errores con nombres individuales de padres.
                  </p>
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setIsAdding(false);
                    setEditingStudent(null);
                  }}
                  className="px-3 py-1.5 border border-slate-300 rounded font-semibold text-slate-700 hover:bg-slate-100"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="px-4 py-1.5 bg-teal-800 hover:bg-teal-900 text-white rounded font-semibold flex items-center gap-1.5 shadow-xs"
                >
                  <Save className="w-4 h-4" />
                  <span>{editingStudent ? 'Actualizar' : 'Guardar Estudiante'}</span>
                </button>
              </div>
            </form>
          ) : (
            <div className="flex justify-between items-center">
              <span className="text-slate-500 font-medium">Listado oficial de estudiantes matriculados en esta aula:</span>
              <button
                onClick={handleStartAdd}
                className="px-3 py-1.5 bg-teal-800 hover:bg-teal-900 text-white rounded-lg font-semibold flex items-center gap-1.5 transition-colors shadow-xs"
              >
                <UserPlus className="w-4 h-4" />
                <span>Inscribir Estudiante</span>
              </button>
            </div>
          )}

          {/* Student List Table */}
          <div className="border border-slate-200 rounded-lg overflow-hidden">
            <table className="w-full text-left border-collapse text-xs">
              <thead className="bg-slate-100 border-b border-slate-200 font-bold text-slate-700">
                <tr>
                  <th className="py-2.5 px-3 w-8">#</th>
                  <th className="py-2.5 px-3">Estudiante</th>
                  <th className="py-2.5 px-2 text-center">Edad</th>
                  <th className="py-2.5 px-2 text-center">Sexo</th>
                  <th className="py-2.5 px-3">Familia</th>
                  <th className="py-2.5 px-3 text-right">Acciones</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {currentSectionStudents.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-8 px-4 text-center text-slate-400">
                      No hay estudiantes en {state.selectedGrade} (Sección {state.selectedSection}) todavía.
                      {onOpenMoveStudent && ' Use "Mover Estudiantes" o "Inscribir Estudiante" para agregar niños a esta sección.'}
                    </td>
                  </tr>
                ) : (
                  currentSectionStudents.map((st, i) => (
                    <tr key={st.id} className="hover:bg-slate-50">
                      <td className="py-2 px-3 text-slate-400 font-medium">{i + 1}</td>
                      <td className="py-2 px-3 font-bold text-slate-900">{st.fullName}</td>
                      <td className="py-2 px-2 text-center">{st.age} Años</td>
                      <td className="py-2 px-2 text-center">{st.gender || '-'}</td>
                      <td className="py-2 px-3 text-slate-600 truncate max-w-xs">{getStudentFamilyName(st)}</td>
                      <td className="py-2 px-3 text-right space-x-2">
                        {onOpenMoveStudent && (
                          <button
                            onClick={() => {
                              onClose();
                              onOpenMoveStudent(st.id);
                            }}
                            className="text-indigo-600 hover:text-indigo-800 font-semibold p-1 hover:bg-indigo-50 rounded"
                            title="Mover a otra sección o curso (conservando evaluaciones)"
                          >
                            <ArrowRightLeft className="w-3.5 h-3.5 inline" />
                          </button>
                        )}
                        <button
                          onClick={() => handleStartEdit(st)}
                          className="text-teal-700 hover:text-teal-900 font-semibold"
                          title="Editar datos"
                        >
                          <Edit3 className="w-3.5 h-3.5 inline" />
                        </button>
                        <button
                          onClick={() => {
                            if (confirm(`¿Eliminar a ${st.fullName}? Se borrarán también sus evaluaciones asociadas.`)) {
                              onDeleteStudent(st.id);
                            }
                          }}
                          className="text-rose-600 hover:text-rose-800 font-semibold"
                          title="Eliminar estudiante"
                        >
                          <Trash2 className="w-3.5 h-3.5 inline" />
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

        </div>

        <div className="px-6 py-3 border-t border-slate-200 bg-slate-50 flex justify-end">
          <button
            onClick={onClose}
            className="px-4 py-1.5 bg-slate-200 hover:bg-slate-300 text-slate-800 font-semibold rounded-lg text-xs transition-colors"
          >
            Cerrar
          </button>
        </div>

      </div>
    </div>
  );
};
