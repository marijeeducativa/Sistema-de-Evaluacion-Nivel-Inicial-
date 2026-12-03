import { SupabaseConfig, AppState, CronLogEntry, CronTaskType, CustomPhrase } from '../types';
import { mergeEvaluations } from './storage';

export interface PingResult {
  success: boolean;
  status: number;
  message: string;
  timestamp: string;
  durationMs: number;
}

export function getCronIntervalMs(frequency: string, customMinutes: number = 5): number {
  switch (frequency) {
    case 'every_5_min':
      return 5 * 60 * 1000;
    case 'hourly':
      return 60 * 60 * 1000;
    case 'daily':
      return 24 * 60 * 60 * 1000;
    case 'weekly':
      return 7 * 24 * 60 * 60 * 1000;
    default:
      return Math.max(1, customMinutes) * 60 * 1000;
  }
}

export async function pingSupabase(config: SupabaseConfig): Promise<PingResult> {
  const timestamp = new Date().toISOString();
  const startTime = performance.now();

  if (!config.url || !config.anonKey) {
    return {
      success: false,
      status: 400,
      message: 'Falta configurar la URL o la Anon Key de Supabase.',
      timestamp,
      durationMs: 0
    };
  }

  const cleanUrl = config.url.trim().replace(/\/+$/, '');
  const tableName = (config.tableName || 'evaluaciones_inicial').trim();
  const testEndpoint = `${cleanUrl}/rest/v1/${tableName}?select=id&limit=1`;

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);

    const response = await fetch(testEndpoint, {
      method: 'GET',
      cache: 'no-store',
      headers: {
        'apikey': config.anonKey.trim(),
        'Authorization': `Bearer ${config.anonKey.trim()}`,
        'Content-Type': 'application/json'
      },
      signal: controller.signal
    });

    clearTimeout(timeoutId);
    const durationMs = Math.round(performance.now() - startTime);

    if (response.ok || response.status === 200 || response.status === 404 || response.status === 401) {
      return {
        success: response.status !== 401,
        status: response.status,
        message: response.status === 401 
          ? 'Servidor activo, pero la Anon Key parece ser inválida (401).' 
          : `Keep-Alive exitoso (${durationMs}ms): Base de datos Supabase despierta y activa.`,
        timestamp,
        durationMs
      };
    } else {
      return {
        success: false,
        status: response.status,
        message: `Respuesta del servidor: HTTP ${response.status} ${response.statusText}`,
        timestamp,
        durationMs
      };
    }
  } catch (error: any) {
    const durationMs = Math.round(performance.now() - startTime);
    return {
      success: false,
      status: 0,
      message: error?.name === 'AbortError' 
        ? 'Tiempo de espera agotado (Timeout) al conectar con Supabase.' 
        : `Error de red al conectar: ${error?.message || 'Host inalcanzable'}`,
      timestamp,
      durationMs
    };
  }
}

export interface SyncMergeOptions {
  dirtyStudentIds?: Set<string>;
  dirtyPeriodKeys?: Set<string>;
  forceOverwriteStructural?: boolean;
  skipPreMerge?: boolean;
}

function mergeCustomPhrases(
  cloudPhrases: CustomPhrase[] = [],
  localPhrases: CustomPhrase[] = []
): CustomPhrase[] {
  const byId = new Map<string, CustomPhrase>();
  cloudPhrases.forEach(p => {
    if (p?.id) byId.set(p.id, p);
  });
  localPhrases.forEach(p => {
    if (p?.id) byId.set(p.id, p);
  });
  return Array.from(byId.values());
}

export async function syncStateToSupabase(
  state: AppState, 
  onProgress?: (msg: string) => void,
  options?: SyncMergeOptions
): Promise<{
  success: boolean;
  message: string;
  durationMs: number;
  status: number;
  mergedState?: AppState;
  updatedAt?: string;
}> {
  const { supabaseConfig } = state;
  const startTime = performance.now();

  if (!supabaseConfig.url || !supabaseConfig.anonKey) {
    return { 
      success: false, 
      message: 'Configure las credenciales de Supabase antes de sincronizar.',
      durationMs: 0,
      status: 400
    };
  }

  const cleanUrl = supabaseConfig.url.trim().replace(/\/+$/, '');
  const tableName = (supabaseConfig.tableName || 'evaluaciones_inicial').trim();
  const endpoint = `${cleanUrl}/rest/v1/${tableName}`;
  const schoolCode = state.schoolInfo.code || '05102';

  try {
    let stateToSave: AppState = state;

    // Read-Merge-Write safeguard: never overwrite another teacher's or admin's changes in the cloud
    if (!options?.skipPreMerge) {
      onProgress?.('Sincronizando cambios de otras aulas antes de guardar...');
      const latestCloud = await fetchLatestStateFromSupabase(supabaseConfig, schoolCode);

      if (!latestCloud.success && !latestCloud.notFound) {
        const durationMs = Math.round(performance.now() - startTime);
        return {
          success: false,
          message: latestCloud.message || 'No se pudo verificar el estado previo en Supabase; se reintentará automáticamente.',
          durationMs,
          status: 0
        };
      }

      if (latestCloud.success && latestCloud.data) {
        const cloud = latestCloud.data;
        const mergedEvaluations = mergeEvaluations(
          cloud.evaluations || {},
          state.evaluations || {},
          options?.dirtyStudentIds,
          options?.dirtyPeriodKeys
        );

        const useLocalStructural = Boolean(options?.forceOverwriteStructural);
        stateToSave = {
          ...cloud,
          ...state,
          schoolInfo: useLocalStructural
            ? state.schoolInfo
            : cloud.schoolInfo?.name
            ? cloud.schoolInfo
            : state.schoolInfo,
          students: useLocalStructural
            ? state.students
            : cloud.students && cloud.students.length > 0
            ? cloud.students
            : state.students,
          teachers: useLocalStructural
            ? state.teachers
            : cloud.teachers && cloud.teachers.length > 0
            ? cloud.teachers
            : state.teachers,
          users: useLocalStructural
            ? state.users
            : cloud.users && cloud.users.length > 0
            ? cloud.users
            : state.users,
          customPhrases: mergeCustomPhrases(cloud.customPhrases || [], state.customPhrases || []),
          evaluations: mergedEvaluations
        };
      }
    }

    onProgress?.(`Enviando copia a tabla '${tableName}'...`);
    const recordId = `eval-${schoolCode}`;
    const updatedAtIso = new Date().toISOString();
    const payload = {
      id: recordId,
      school_code: schoolCode,
      academic_year: stateToSave.schoolInfo.academicYear || '2024-2025',
      period: stateToSave.currentPeriod || 'P1',
      data: stateToSave,
      updated_at: updatedAtIso
    };

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000);

    const response = await fetch(`${endpoint}?on_conflict=id`, {
      method: 'POST',
      headers: {
        'apikey': supabaseConfig.anonKey.trim(),
        'Authorization': `Bearer ${supabaseConfig.anonKey.trim()}`,
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates,return=minimal'
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    clearTimeout(timeoutId);
    const durationMs = Math.round(performance.now() - startTime);

    if (response.ok || response.status === 201 || response.status === 204) {
      return { 
        success: true, 
        message: `Copia de seguridad guardada en Supabase tabla '${tableName}' (${durationMs}ms).`,
        durationMs,
        status: response.status,
        mergedState: stateToSave,
        updatedAt: updatedAtIso
      };
    } else {
      const errText = await response.text().catch(() => '');
      return { 
        success: false, 
        message: `Error al respaldar en Supabase (HTTP ${response.status}): ${errText || response.statusText}`,
        durationMs,
        status: response.status
      };
    }
  } catch (err: any) {
    const durationMs = Math.round(performance.now() - startTime);
    return { 
      success: false, 
      message: `Fallo de conexión al respaldar: ${err?.message || 'Error de red'}`,
      durationMs,
      status: 0
    };
  }
}

export async function fetchLatestStateFromSupabase(
  config: SupabaseConfig,
  schoolCode: string = '05102'
): Promise<{ success: boolean; notFound?: boolean; data?: AppState; updatedAt?: string; message: string }> {
  if (!config.url || !config.anonKey) {
    return { success: false, message: 'Faltan credenciales de Supabase.' };
  }

  const cleanUrl = config.url.trim().replace(/\/+$/, '');
  const tableName = (config.tableName || 'evaluaciones_inicial').trim();
  const recordId = `eval-${schoolCode || '05102'}`;
  const primaryEndpoint = `${cleanUrl}/rest/v1/${tableName}?id=eq.${encodeURIComponent(recordId)}&select=*&limit=1`;
  const fallbackEndpoint = `${cleanUrl}/rest/v1/${tableName}?select=*&order=updated_at.desc&limit=1`;

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 20000);

    const headers = {
      'apikey': config.anonKey.trim(),
      'Authorization': `Bearer ${config.anonKey.trim()}`,
      'Content-Type': 'application/json'
    };

    let response = await fetch(primaryEndpoint, {
      method: 'GET',
      cache: 'no-store',
      headers,
      signal: controller.signal
    });

    if (response.ok) {
      let records = await response.json();
      if (!Array.isArray(records) || records.length === 0) {
        response = await fetch(fallbackEndpoint, {
          method: 'GET',
          cache: 'no-store',
          headers,
          signal: controller.signal
        });
        if (response.ok) {
          records = await response.json();
        }
      }

      clearTimeout(timeoutId);

      if (Array.isArray(records) && records.length > 0 && records[0].data) {
        return { 
          success: true, 
          data: records[0].data as AppState, 
          updatedAt: records[0].updated_at,
          message: 'Datos recuperados exitosamente desde Supabase.' 
        };
      }
      return { success: false, notFound: true, message: 'No hay registros en Supabase todavía.' };
    } else {
      clearTimeout(timeoutId);
      const errText = await response.text().catch(() => '');
      return { success: false, message: `Error al consultar Supabase (HTTP ${response.status}): ${errText || response.statusText}` };
    }
  } catch (err: any) {
    return { success: false, message: `Error de red al consultar Supabase: ${err?.message}` };
  }
}

// Unified Cron Task Runner
export async function runCronMaintenanceTask(
  state: AppState,
  taskOverride?: CronTaskType
): Promise<{ log: CronLogEntry; updatedConfig: SupabaseConfig }> {
  const config = state.supabaseConfig;
  const taskToRun: CronTaskType = taskOverride || config.cronTask || 'keep_alive';
  const timestamp = new Date().toISOString();

  let log: CronLogEntry;

  if (taskToRun === 'backup') {
    const res = await syncStateToSupabase(state);
    log = {
      id: `log-${Date.now()}`,
      timestamp,
      task: 'backup',
      success: res.success,
      status: res.status,
      message: res.message,
      durationMs: res.durationMs
    };
  } else if (taskToRun === 'audit') {
    const startTime = performance.now();
    // Audit data completeness
    const totalStudents = state.students.length;
    let completed = 0;
    state.students.forEach(st => {
      const obs = state.evaluations[st.id]?.[state.currentPeriod]?.observations;
      if (obs?.strengths && obs?.recommendations) completed++;
    });
    const durationMs = Math.round(performance.now() - startTime);
    log = {
      id: `log-${Date.now()}`,
      timestamp,
      task: 'audit',
      success: true,
      status: 200,
      message: `Auditoría completada: ${completed} de ${totalStudents} estudiantes con boletín completo en ${state.currentPeriod}.`,
      durationMs
    };
  } else {
    // Default keep_alive ping
    const res = await pingSupabase(config);
    log = {
      id: `log-${Date.now()}`,
      timestamp,
      task: 'keep_alive',
      success: res.success,
      status: res.status,
      message: res.message,
      durationMs: res.durationMs
    };
  }

  const updatedLogs = [log, ...(config.executionLogs || [])].slice(0, 15);

  const updatedConfig: SupabaseConfig = {
    ...config,
    totalPings: config.totalPings + 1,
    successfulPings: log.success ? config.successfulPings + 1 : config.successfulPings,
    lastPingAt: timestamp,
    lastPingStatus: log.success ? 'success' : 'error',
    lastPingMessage: log.message,
    executionLogs: updatedLogs
  };

  return { log, updatedConfig };
}
