import { SupabaseConfig, AppState, CronLogEntry, CronTaskType, CustomPhrase } from '../types';
import { mergeEvaluations, mergeStudents, mergeTeachers, mergeUsers } from './storage';

export interface PingResult {
  success: boolean;
  status: number;
  message: string;
  timestamp: string;
  durationMs: number;
}

export function getCronIntervalMs(frequency: string, customMinutes: number = 5040): number {
  switch (frequency) {
    case 'every_5_min':
      return 5 * 60 * 1000;
    case 'hourly':
      return 60 * 60 * 1000;
    case 'daily':
      return 24 * 60 * 60 * 1000;
    case 'twice_weekly':
      return 84 * 60 * 60 * 1000; // ~3.5 días (2 veces por semana)
    case 'weekly':
      return 7 * 24 * 60 * 60 * 1000;
    default:
      return Math.max(1, customMinutes) * 60 * 1000;
  }
}

export async function pingSupabase(
  config: SupabaseConfig,
  schoolCode: string = '05102'
): Promise<PingResult> {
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
  const heartbeatEndpoint = `${cleanUrl}/rest/v1/cron_maintenance_logs?on_conflict=id`;
  const fallbackEndpoint = `${cleanUrl}/rest/v1/${tableName}?select=id&limit=1`;
  const headers = {
    'apikey': config.anonKey.trim(),
    'Authorization': `Bearer ${config.anonKey.trim()}`,
    'Content-Type': 'application/json'
  };

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);

    // Lightweight 1-row UPSERT heartbeat (~180 bytes upload, 0 bytes response) counts as DB write activity
    let response = await fetch(heartbeatEndpoint, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        ...headers,
        'Prefer': 'resolution=merge-duplicates,return=minimal'
      },
      body: JSON.stringify({
        id: '00000000-0000-0000-0000-000000005102',
        school_code: schoolCode || '05102',
        task: 'keep_alive',
        success: true,
        status: 200,
        message: 'Keep-alive bisemanal (mínimo consumo)',
        duration_ms: 0,
        timestamp
      }),
      signal: controller.signal
    });

    // Fallback to minimal SELECT id if cron_maintenance_logs table is absent
    if (!response.ok && response.status !== 401) {
      response = await fetch(fallbackEndpoint, {
        method: 'GET',
        cache: 'no-store',
        headers,
        signal: controller.signal
      });
    }

    clearTimeout(timeoutId);
    const durationMs = Math.round(performance.now() - startTime);

    if (response.ok || response.status === 200 || response.status === 201 || response.status === 204 || response.status === 404 || response.status === 401) {
      return {
        success: response.status !== 401,
        status: response.status,
        message: response.status === 401
          ? 'Servidor activo, pero la Anon Key parece ser inválida (401).'
          : `Keep-Alive escrito (${durationMs}ms): BD activa con mínimo consumo (<1 KB).`,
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

function isSameTimestamp(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const msA = new Date(a).getTime();
  const msB = new Date(b).getTime();
  return Number.isFinite(msA) && Number.isFinite(msB) && msA === msB;
}

export interface SyncMergeOptions {
  dirtyStudentIds?: Set<string>;
  dirtyPeriodKeys?: Set<string>;
  dirtyStructuralStudentIds?: Set<string>;
  deletedStudentIds?: Set<string>;
  dirtyUserIds?: Set<string>;
  deletedUserIds?: Set<string>;
  forceOverwriteStructural?: boolean;
  skipPreMerge?: boolean;
  knownCloudUpdatedAt?: string;
}

export function mergeCustomPhrases(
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

    // Read-Merge-Write safeguard: skip heavy 755KB GET if lightweight updated_at matches our local baseline
    if (!options?.skipPreMerge) {
      let needsFullPreMergeFetch = true;

      if (options?.knownCloudUpdatedAt) {
        const meta = await fetchCloudVersionTimestamp(supabaseConfig, schoolCode);
        if (!meta.success && !meta.notFound) {
          const durationMs = Math.round(performance.now() - startTime);
          return {
            success: false,
            message: meta.message || 'No se pudo verificar el estado previo en Supabase; se reintentará automáticamente.',
            durationMs,
            status: 0
          };
        }
        if (meta.notFound || (meta.success && isSameTimestamp(meta.updatedAt, options.knownCloudUpdatedAt))) {
          needsFullPreMergeFetch = false;
        }
      }

      if (needsFullPreMergeFetch) {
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

          const deletedStudentSet = new Set<string>([
            ...(cloud.deletedStudentIds || []),
            ...(state.deletedStudentIds || []),
            ...(options?.deletedStudentIds || [])
          ]);
          options?.dirtyStructuralStudentIds?.forEach(id => deletedStudentSet.delete(id));

          const deletedUserSet = new Set<string>([
            ...(cloud.deletedUserIds || []),
            ...(state.deletedUserIds || []),
            ...(options?.deletedUserIds || [])
          ]);
          options?.dirtyUserIds?.forEach(id => deletedUserSet.delete(id));

          const mergedStudents = mergeStudents(
            cloud.students || [],
            state.students || [],
            options?.dirtyStructuralStudentIds,
            deletedStudentSet
          );

          const mergedUsers = mergeUsers(
            cloud.users || [],
            state.users || [],
            options?.dirtyUserIds,
            deletedUserSet
          );

          const mergedTeachers = mergeTeachers(
            cloud.teachers || [],
            state.teachers || [],
            Boolean(options?.dirtyUserIds && options.dirtyUserIds.size > 0)
          );

          const useLocalSchoolInfo = Boolean(options?.forceOverwriteStructural);
          stateToSave = {
            ...cloud,
            ...state,
            schoolInfo: useLocalSchoolInfo
              ? state.schoolInfo
              : cloud.schoolInfo?.name
              ? cloud.schoolInfo
              : state.schoolInfo,
            students: mergedStudents,
            teachers: mergedTeachers,
            users: mergedUsers,
            deletedStudentIds: Array.from(deletedStudentSet).slice(-100),
            deletedUserIds: Array.from(deletedUserSet).slice(-100),
            customPhrases: mergeCustomPhrases(cloud.customPhrases || [], state.customPhrases || []),
            evaluations: mergedEvaluations
          };
        }
      }
    }

    // Trim executionLogs before saving to avoid payload bloat
    if (Array.isArray(stateToSave.supabaseConfig?.executionLogs) && stateToSave.supabaseConfig.executionLogs.length > 5) {
      stateToSave = {
        ...stateToSave,
        supabaseConfig: {
          ...stateToSave.supabaseConfig,
          executionLogs: stateToSave.supabaseConfig.executionLogs.slice(0, 5)
        }
      };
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

/**
 * Ultra-lightweight (~60 bytes) metadata check to avoid downloading ~755KB when nothing changed.
 */
export async function fetchCloudVersionTimestamp(
  config: SupabaseConfig,
  schoolCode: string = '05102'
): Promise<{ success: boolean; notFound?: boolean; updatedAt?: string; message?: string }> {
  if (!config.url || !config.anonKey) {
    return { success: false, message: 'Faltan credenciales de Supabase.' };
  }

  const cleanUrl = config.url.trim().replace(/\/+$/, '');
  const tableName = (config.tableName || 'evaluaciones_inicial').trim();
  const recordId = `eval-${schoolCode || '05102'}`;
  const primaryEndpoint = `${cleanUrl}/rest/v1/${tableName}?id=eq.${encodeURIComponent(recordId)}&select=id,updated_at&limit=1`;
  const fallbackEndpoint = `${cleanUrl}/rest/v1/${tableName}?select=id,updated_at&order=updated_at.desc&limit=1`;

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);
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
      if (Array.isArray(records) && records.length > 0) {
        return { success: true, updatedAt: records[0].updated_at || '' };
      }
      return { success: false, notFound: true, message: 'No hay registros en Supabase todavía.' };
    } else {
      clearTimeout(timeoutId);
      const errText = await response.text().catch(() => '');
      return { success: false, message: `Error al consultar versión en Supabase (HTTP ${response.status}): ${errText || response.statusText}` };
    }
  } catch (err: any) {
    return { success: false, message: `Error de red al consultar versión: ${err?.message}` };
  }
}

export async function fetchLatestStateFromSupabase(
  config: SupabaseConfig,
  schoolCode: string = '05102',
  knownUpdatedAt?: string
): Promise<{ success: boolean; notFound?: boolean; unchanged?: boolean; data?: AppState; updatedAt?: string; message: string }> {
  if (!config.url || !config.anonKey) {
    return { success: false, message: 'Faltan credenciales de Supabase.' };
  }

  // Conditional check: only download the full payload if updated_at actually changed!
  if (knownUpdatedAt) {
    const meta = await fetchCloudVersionTimestamp(config, schoolCode);
    if (!meta.success) {
      return { success: false, notFound: meta.notFound, message: meta.message || 'Error al verificar cambios.' };
    }
    if (meta.updatedAt && isSameTimestamp(meta.updatedAt, knownUpdatedAt)) {
      return {
        success: true,
        unchanged: true,
        updatedAt: meta.updatedAt,
        message: 'Sin cambios remotos en Supabase.'
      };
    }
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
    // Default lightweight keep_alive upsert (180 bytes)
    const res = await pingSupabase(config, state.schoolInfo?.code || '05102');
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

  const updatedLogs = [log, ...(config.executionLogs || [])].slice(0, 5);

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
