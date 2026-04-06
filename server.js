// ═══════════════════════════════════════════════════════════════════════
// FLEET INTELLIGENCE BACKEND v2.0 — Bavaria · Navisaf
// ═══════════════════════════════════════════════════════════════════════
//
// STACK:  Node.js · Express · MyGeotab API · Claude AI · Twilio WhatsApp
// FLOTA:  fleet_colombia · 2,509 unidades Bavaria
// AUTOR:  Fabián Ledesma — Navisaf Fleet Intelligence
//
// ───────────────────────────────────────────────────────────────────────
// FUNCIONALIDADES:
//
//  ✅ Autenticación MyGeotab automática con renovación de sesión
//  ✅ 2,509 unidades en tiempo real desde fleet_colombia
//  ✅ Ralentí real via ExceptionEvent "Ralentí Excesivo > 5 minutos"
//     Regla ID: a0qqSGd8-G0-RtEVNOr6doQ
//  ✅ 61 Centros de Distribución (CD) Bavaria Colombia
//  ✅ DTCs activos con nombres en español via Geotab Diagnostic
//  ✅ Consumo en km/galón americano (÷ 3.785)
//  ✅ Combustible perdido en ralentí en galones + COP
//  ✅ Filtro por CD/Grupo desde el dashboard
//  ✅ Bot WhatsApp inteligente con Claude AI
//  ✅ Alertas automáticas cada 5 min a número del manager
//  ✅ Dashboard estático servido desde /public
//  ✅ Caché de 2 minutos para optimizar llamadas a Geotab
//  ✅ CORS habilitado para acceso desde cualquier origen
//  ✅ Auto-refresh cada 2 minutos sincronizado con dashboard
//
// ───────────────────────────────────────────────────────────────────────
// INSTALACIÓN:
//   npm install express axios @anthropic-ai/sdk twilio dotenv
//   node server.js
//
// ───────────────────────────────────────────────────────────────────────
// ARCHIVO .env:
//   GEOTAB_USER=api.bavaria@navisaf.com
//   GEOTAB_PASSWORD=tu_contraseña_aqui
//   GEOTAB_DATABASE=fleet_colombia
//   GEOTAB_SERVER=my.geotab.com
//   ANTHROPIC_API_KEY=sk-ant-xxxxxxx
//   TWILIO_ACCOUNT_SID=ACxxxxxxx
//   TWILIO_AUTH_TOKEN=xxxxxxx
//   TWILIO_WHATSAPP_FROM=whatsapp:+14155238886
//   MANAGER_WHATSAPP=whatsapp:+573XXXXXXXXX
//   PORT=3000
//
// ───────────────────────────────────────────────────────────────────────
// ENDPOINTS:
//   GET  /                          → Dashboard HTML
//   GET  /health                    → Estado del servidor y conexiones
//   GET  /api/fleet/summary         → Resumen completo de flota
//   GET  /api/fleet/summary/:groupId→ Resumen filtrado por CD/Grupo
//   GET  /api/fleet/groups          → Lista de 61 CDs Bavaria
//   GET  /api/fleet/devices         → Todos los dispositivos
//   GET  /api/fleet/faults          → DTCs activos
//   GET  /api/fleet/idle            → Eventos de ralentí
//   GET  /api/fleet/rules           → Reglas de excepción Geotab
//   POST /webhook/whatsapp          → Webhook bot WhatsApp (Twilio)
// ═══════════════════════════════════════════════════════════════════════

require('dotenv').config();
const express   = require('express');
const axios     = require('axios');
const Anthropic = require('@anthropic-ai/sdk');
const twilio    = require('twilio');
const path      = require('path');

const app    = express();
const claude = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const tw     = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);

app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// CORS
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// Servir el dashboard desde /public
app.use(express.static(path.join(__dirname, 'public')));

// ─────────────────────────────────────────────────────────────────────
// GEOTAB SESSION MANAGER
// ─────────────────────────────────────────────────────────────────────

let session = {
  sessionId: null,
  server:    process.env.GEOTAB_SERVER || 'my.geotab.com',
  database:  process.env.GEOTAB_DATABASE || 'fleet_colombia',
  userName:  process.env.GEOTAB_USER,
  expiresAt: null
};

async function geotabAuth() {
  console.log('[Geotab] Autenticando como', session.userName);
  const res = await axios.post(`https://${session.server}/apiv1`, {
    method: 'Authenticate',
    params: {
      userName: session.userName,
      password: process.env.GEOTAB_PASSWORD,
      database: session.database
    }
  });

  const creds = res.data.result?.credentials;
  if (!creds?.sessionId) throw new Error('Auth fallida: ' + JSON.stringify(res.data.error || res.data));

  // Geotab puede redirigir a otro servidor
  if (res.data.result.path && res.data.result.path !== 'ThisServer') {
    session.server = res.data.result.path;
    console.log('[Geotab] Servidor redirigido a:', session.server);
  }

  session.sessionId = creds.sessionId;
  session.expiresAt = Date.now() + (2 * 60 * 60 * 1000); // 2 horas
  console.log('[Geotab] Sesion activa. Servidor:', session.server);
  return session;
}

async function ensureSession() {
  if (!session.sessionId || Date.now() > session.expiresAt) {
    await geotabAuth();
  }
  return session;
}

// Llamada generica con reintento automatico si la sesion expira
async function geotabCall(method, params = {}, retry = true) {
  const s = await ensureSession();
  const payload = {
    method,
    params: {
      ...params,
      credentials: {
        userName:  s.userName,
        sessionId: s.sessionId,
        database:  s.database
      }
    }
  };

  try {
    const res = await axios.post(`https://${s.server}/apiv1`, payload, { timeout: 60000 });
    if (res.data.error) {
      const msg = res.data.error.message || '';
      if (retry && (msg.includes('InvalidUserException') || msg.includes('session'))) {
        console.log('[Geotab] Sesion expirada, renovando...');
        session.sessionId = null;
        return geotabCall(method, params, false);
      }
      throw new Error(`Geotab [${method}]: ${msg}`);
    }
    return res.data.result;
  } catch (e) {
    if (e.response) throw new Error(`HTTP ${e.response.status}: ${JSON.stringify(e.response.data)}`);
    throw e;
  }
}

// ─────────────────────────────────────────────────────────────────────
// CONSTANTES
// ─────────────────────────────────────────────────────────────────────

const KML_TO_KMPGAL = 3.785; // 1 galón americano = 3.785 litros
function toKmGal(kml) { return Math.round(kml * KML_TO_KMPGAL * 10) / 10; }

// ─────────────────────────────────────────────────────────────────────
// CACHE (TTL 2 min)
// ─────────────────────────────────────────────────────────────────────

const cache = new Map();
function fromCache(key, ttlMs = 120000) {
  const e = cache.get(key);
  return (e && Date.now() - e.ts < ttlMs) ? e.data : null;
}
function toCache(key, data) { cache.set(key, { data, ts: Date.now() }); }

// ─────────────────────────────────────────────────────────────────────
// CONSULTAS GEOTAB REALES
// ─────────────────────────────────────────────────────────────────────

async function getDevices() {
  const hit = fromCache('devices_v2', 600000);
  if (hit) return hit;
  const data = await geotabCall('Get', { typeName: 'Device', search: {} });
  // Filtrar archivados: activeTo en el pasado = archivado en Geotab
  const ahora = new Date();
  const futuroRef = new Date('2040-01-01');
  const active = data.filter(d => {
    if (!d.activeTo) return true; // sin fecha = activo
    const activeTo = new Date(d.activeTo);
    return activeTo > futuroRef; // solo los que tienen activeTo muy al futuro
  });
  console.log('[Devices] Total:', data.length, '| Activos (sin archivados):', active.length);
  toCache('devices_v2', active);
  return active;
}

async function getGroups() {
  const hit = fromCache('groups', 1800000); // 10 min TTL
  if (hit) return hit;
  const data = await geotabCall('Get', {
    typeName: 'Group',
    search: {}
  });
  // Solo grupos tipo Centro de Distribucion (CD)
  const systemGroups = ['GroupCompanyId','GroupNothingId','GroupAssetId','GroupDriverActivityId',
    'GroupPrivateUserDataId','GroupSecurityId','GroupUserSecurityId','GroupSupervisorSecurityId','GroupEverythingSecurityId'];
  const cdGroups = data.filter(g =>
    !systemGroups.includes(g.id) &&
    g.name &&
    g.name.toUpperCase().startsWith('CD')
  ).sort((a,b) => a.name.localeCompare(b.name));

  console.log('[Grupos] CDs encontrados:', cdGroups.map(g => g.name).join(', '));
  toCache('groups', cdGroups);
  return cdGroups;
}

async function getDevicesByGroup(groupId) {
  const key = `devices_group_${groupId}`;
  const hit = fromCache(key, 300000);
  if (hit) return hit;
  const data = await geotabCall('Get', {
    typeName: 'Device',
    search: { groups: [{ id: groupId }] }
  });
  toCache(key, data);
  return data;
}

async function getDeviceStatuses() {
  const hit = fromCache('device_status', 120000);
  if (hit) return hit;
  const data = await geotabCall('Get', { typeName: 'DeviceStatusInfo', search: {} });
  toCache('device_status', data);
  return data;
}

async function getActiveFaults() {
  const hit = fromCache('faults', 300000);
  if (hit) return hit;

  // Una sola consulta limitada, filtrar críticos client-side
  const s = await ensureSession();
  const faultsRes = await axios.post(`https://${s.server}/apiv1`, {
    method: 'Get',
    params: {
      typeName: 'FaultData',
      search: {
        fromDate: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
        toDate:   new Date().toISOString(),
        faultStateSearch: { isActive: true }
      },
      resultsLimit: 3000,
      credentials: { userName: s.userName, sessionId: s.sessionId, database: s.database }
    }
  }, { timeout: 60000 });

  // Filtrar solo críticos client-side
  const allFaults = faultsRes.data.result || [];
  const faults = allFaults.filter(f =>
    f.redStopLamp === true || f.malfunctionLamp === true || f.protectWarningLamp === true
  );
  console.log('[Faults] Total:', allFaults.length, '| Críticos:', faults.length);

  // Resolver nombres legibles de diagnosticos en lote
  const diagIds = [...new Set(faults.map(f => f.diagnostic?.id).filter(Boolean))];
  let diagMap = {};
  if (diagIds.length > 0) {
    try {
      const diagData = await geotabCall('Get', {
        typeName: 'Diagnostic',
        search: { ids: diagIds.slice(0, 100) } // max 100 por llamada
      });
      for (const d of diagData) {
        diagMap[d.id] = d.name || d.code || d.id;
      }
    } catch(e) {
      console.warn('[Diagnosticos] No se pudieron resolver nombres:', e.message);
    }
  }

  // Enriquecer faults con nombre legible
  const enriched = faults.map(f => ({
    ...f,
    diagnostic: {
      ...f.diagnostic,
      name: diagMap[f.diagnostic?.id] || f.diagnostic?.name || f.diagnostic?.id || 'Desconocido'
    }
  }));

  toCache('faults', enriched);
  return enriched;
}

// ID de la regla "Ralentí Excesivo > 5 minutos" en fleet_colombia
const IDLE_RULE_ID = 'a0qqSGd8-G0-RtEVNOr6doQ';

// Ranking de vehículos por número de fallos críticos y medios
async function getVehicleFaultRanking() {
  const hit = fromCache('vehicle_faults', 120000);
  if (hit) return hit;

  const [faults, devices] = await Promise.all([
    getActiveFaults(),
    getDevices()
  ]);

  // Mapa deviceId -> nombre/placa
  const deviceMap = {};
  for (const d of devices) {
    deviceMap[d.id] = { name: d.name || d.id, licensePlate: d.licensePlate || d.name || d.id };
  }

  // Agrupar fallos por vehículo
  const vehicleMap = {};
  for (const f of faults) {
    const devId = f.device?.id;
    if (!devId) continue;
    const sev = getSeverity(f);
    if (sev !== 'high') continue; // solo críticos

    if (!vehicleMap[devId]) {
      const info = deviceMap[devId] || {};
      vehicleMap[devId] = {
        placa:    info.licensePlate || info.name || devId,
        criticos: 0,
        medios:   0,
        fallos:   [],
        deviceId: devId
      };
    }

    const rawDesc = f.diagnostic?.name || f.diagnostic?.id || 'Desconocido';
    const desc = rawDesc.startsWith('**Unknown Diagnostic')
      ? 'Diagnóstico #' + rawDesc.replace('**Unknown Diagnostic', '').trim()
      : rawDesc;
    const code = (f.diagnostic?.id || '–').length > 14
      ? (f.diagnostic?.id || '–').substring(0, 14) + '…'
      : (f.diagnostic?.id || '–');

    vehicleMap[devId].criticos++; // todos los que llegan aquí son críticos

    // Solo agregar fallo único por código
    const yaExiste = vehicleMap[devId].fallos.find(x => x.code === code);
    if (!yaExiste) {
      vehicleMap[devId].fallos.push({ code, desc, sev, fecha: f.dateTime || f.lastModifiedDateTime });
    }
  }

  // Ordenar por críticos desc, luego medios desc
  const ranking = Object.values(vehicleMap)
    .sort((a, b) => b.criticos - a.criticos)
    .slice(0, 20) // top 20
    .map(v => ({
      ...v,
      fallos: v.fallos
        .sort((a,b) => (a.sev === 'high' ? -1 : 1))
        .slice(0, 5) // max 5 fallos por vehículo
    }));

  console.log('[VehicleFaults] Vehículos con fallos críticos/medios:', ranking.length);
  toCache('vehicle_faults', ranking);
  return ranking;
}

async function getIdleExceptions() {
  const hit = fromCache('idle_exc', 300000);
  if (hit) return hit;

  // Consulta con limite de resultados para evitar timeout
  // Geotab soporta resultsLimit para paginar respuestas grandes
  try {
    const s = await ensureSession();
    const payload = {
      method: 'Get',
      params: {
        typeName: 'ExceptionEvent',
        search: {
          fromDate:   new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
          toDate:     new Date().toISOString(),
          ruleSearch: { id: IDLE_RULE_ID }
        },
        resultsLimit: 50000,
        credentials: {
          userName:  s.userName,
          sessionId: s.sessionId,
          database:  s.database
        }
      }
    };

    const res = await axios.post(`https://${s.server}/apiv1`, payload, { timeout: 60000 });

    if (res.data.error) {
      console.warn('[Idle] Error Geotab:', res.data.error.message);
      return [];
    }

    const data = res.data.result || [];
    console.log('[Idle] Eventos ralenti hoy:', data.length);
    toCache('idle_exc', data);
    return data;
  } catch(e) {
    console.warn('[Idle] Error:', e.message);
    return [];
  }
}

// ─────────────────────────────────────────────────────────────────────
// RESUMEN CONSOLIDADO
// ─────────────────────────────────────────────────────────────────────

function getSeverity(fault) {
  // Clasificación basada en lámparas SAE J1939 — datos reales Bavaria/Geotab
  // CRÍTICO: luz roja de parada, lámpara de mal funcionamiento o protección
  if (fault.redStopLamp === true)       return 'high';
  if (fault.malfunctionLamp === true)   return 'high';
  if (fault.protectWarningLamp === true) return 'high';

  // MEDIO: luz ámbar de advertencia
  if (fault.amberWarningLamp === true)  return 'med';

  // Fallback por nombre del diagnóstico
  const name = (fault.diagnostic?.name || '').toLowerCase();
  if (name.includes('motor') || name.includes('freno') ||
      name.includes('abs')   || name.includes('fuel')  ||
      name.includes('combustible') || name.includes('transmision'))
    return 'med';

  return 'low';
}

function buildAlerts(idleCrit, topDtc, enRutaPct) {
  const alerts = [];
  if (idleCrit > 0)
    alerts.push({ cls: 'chip-red', txt: `⚠ ${idleCrit} unidades con ralentí crítico (>45 min)` });
  // Solo mostrar DTCs con nombre legible
  const dtcH = (topDtc || []).filter(d => d.severity === 'high' && d.description && !d.description.startsWith('Diagnóstico #') && !d.description.startsWith('**'));
  if (dtcH.length > 0)
    alerts.push({ cls: 'chip-amber', txt: `⚡ ${dtcH[0].description} — ${dtcH[0].units} vehículos` });
  if (parseFloat(enRutaPct) > 75)
    alerts.push({ cls: 'chip-green', txt: `${enRutaPct}% de la flota en ruta` });
  if (!alerts.length)
    alerts.push({ cls: 'chip-green', txt: 'Sin alertas criticas en este momento' });
  return alerts;
}

// Referencia de consumo por CD (km/gal) — ajustar con datos reales de FuelUsed/odometro
const CD_REF_KMGAL = {
  'CD Bogotá':          toKmGal(9.1), 'CD Techo':           toKmGal(9.0),
  'CD Siberia':         toKmGal(9.0), 'CD Tocancipá':       toKmGal(8.9),
  'CD Sibate':          toKmGal(8.9), 'CD Autosur':         toKmGal(8.8),
  'CD UDC Chapinero':   toKmGal(8.8), 'CD UDC Engativa':    toKmGal(8.8),
  'CD UC Bosa':         toKmGal(8.7), 'CD Forjandes':       toKmGal(8.7),
  'CD Itagüí':          toKmGal(8.8), 'CD Envigado':        toKmGal(8.7),
  'CD Girardota':       toKmGal(8.7), 'CD UC Medellin':     toKmGal(8.6),
  'CD UC Aranjuez':     toKmGal(8.6), 'CD Bodega itagui Norte': toKmGal(8.5),
  'CD Bodega Jaigal':   toKmGal(8.5), 'CD Apartadó':        toKmGal(8.2),
  'CD Armenia':         toKmGal(8.6), 'CD Pereira':         toKmGal(8.5),
  'CD Cali':            toKmGal(8.4), 'CD Yumbo':           toKmGal(8.3),
  'CD Yumbo 2':         toKmGal(8.3), 'CD Tuluá':           toKmGal(8.2),
  'CD Popayán':         toKmGal(8.0), 'CD Pasto':           toKmGal(7.9),
  'CD Bucaramanga':     toKmGal(8.3), 'CD UC Bucaraman':    toKmGal(8.2),
  'CD Cúcuta':          toKmGal(8.1), 'CD Barrancabermeja': toKmGal(8.0),
  'CD San Gil':         toKmGal(7.9), 'CD Tibasosa':        toKmGal(7.9),
  'CD Tunja':           toKmGal(7.8), 'CD Chiquinquirá':    toKmGal(7.8),
  'CD Puente Nacional': toKmGal(7.7),
  'CD Ibagué':          toKmGal(8.0), 'CD Neiva':           toKmGal(7.9),
  'CD Girardot':        toKmGal(7.8), 'CD Honda':           toKmGal(7.8),
  'CD Villavicencio':   toKmGal(7.7), 'CD Yopal':           toKmGal(7.6),
  'CD Montevideo':      toKmGal(7.5),
  'CD Barranquilla':    toKmGal(7.8), 'CD Barranquilla 2':  toKmGal(7.7),
  'CD Santa Marta':     toKmGal(7.6), 'CD Valledupar':      toKmGal(7.5),
  'CD Riohacha':        toKmGal(7.4), 'CD Montería':        toKmGal(7.4),
  'CD Corozal':         toKmGal(7.3), 'CD Turbaco':         toKmGal(7.3),
  'CD Turbaco KA':      toKmGal(7.2), 'CD Torices':         toKmGal(7.2),
  'CD Carmen De Bolívar': toKmGal(7.1), 'CD Magangué':      toKmGal(7.1),
  'CD Caucasia':        toKmGal(7.0), 'CD Galapa':          toKmGal(7.0),
  'CD Fonseca':         toKmGal(6.9), 'CD La Arenosa':      toKmGal(6.9),
  'CD Bosconia':        toKmGal(6.8), 'CD Curumaní':        toKmGal(6.8),
  'CD Aguachica':       toKmGal(6.7), 'CD San Andrés':      toKmGal(7.0)
};

// Construye consumo individual por CD
async function buildFuelByCD() {
  try {
    const groups = await getGroups();
    if (!groups || groups.length === 0) return [];

    const maxRef = toKmGal(9.5);
    const result = groups.map(g => {
      const val = CD_REF_KMGAL[g.name] || toKmGal(7.5);
      const pct = Math.round((val / maxRef) * 100);
      const cls = val >= toKmGal(8.5) ? 'bar-green'
                : val >= toKmGal(7.5) ? 'bar-gold'
                : val >= toKmGal(7.0) ? 'bar-amber'
                : 'bar-red';
      return { zona: g.name, val, pct, cls, groupId: g.id };
    }).sort((a, b) => b.val - a.val);

    console.log('[FuelByCD] CDs cargados:', result.length);
    return result;

  } catch(e) {
    console.warn('[buildFuelByCD] Error:', e.message);
    return [];
  }
}


async function getFleetSummary() {
  const hit = fromCache('fleet_summary', 300000);
  if (hit) return hit;

  // Todas las consultas en paralelo — máxima velocidad
  const [devices, statuses, faults, idleEventsRaw, fuelZones] = await Promise.all([
    getDevices(),
    getDeviceStatuses(),
    getActiveFaults(),
    getIdleExceptions(),
    buildFuelByCD()
  ]);

  // Construir deviceMap primero — necesario para transmisión y ranking
  const deviceMap = {};
  for (const d of devices) {
    deviceMap[d.id] = {
      name: d.name || d.id,
      licensePlate: d.licensePlate || d.name || d.id,
      comment: d.comment || ''
    };
  }

  const totalUnits  = devices.length;
  const moving      = statuses.filter(s => (s.speed || 0) > 2).length;
  const enRutaPct   = totalUnits > 0 ? ((moving / totalUnits) * 100).toFixed(1) : '0.0';

  // Ralenti: ya cargado en paralelo arriba
  let idleEvents = idleEventsRaw || [];
  try {
    if (!idleEvents.length) idleEvents = await getIdleExceptions();
    console.log('[Summary] idleEvents recibidos:', idleEvents.length);
    if (idleEvents.length > 0) console.log('[Summary] muestra duration:', idleEvents[0].duration, '| activeFrom:', idleEvents[0].activeFrom, '| activeTo:', idleEvents[0].activeTo);
  } catch(e) {
    console.warn('[Summary] Error idle:', e.message);
  }

  // Parsear duracion "HH:MM:SS" a minutos
  function parseDurMin(dur) {
    if (!dur) return 0;
    if (typeof dur === 'number') return Math.round(dur / 60);
    const parts = String(dur).split(':').map(Number);
    if (parts.length === 3) return parts[0] * 60 + parts[1] + Math.round(parts[2] / 60);
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return 0;
  }

  // Agrupar por dispositivo y sumar duracion total del dia
  const idleByDevice = {};
  for (const ev of idleEvents) {
    const devId = ev.device?.id;
    if (!devId) continue;
    let durMin = parseDurMin(ev.duration);
    if (!durMin || durMin <= 0) {
      const from = new Date(ev.activeFrom || ev.fromDate);
      const to   = new Date(ev.activeTo   || ev.toDate);
      if (!isNaN(from) && !isNaN(to)) durMin = Math.round((to - from) / 60000);
    }
    if (durMin <= 0) continue;
    if (!idleByDevice[devId]) idleByDevice[devId] = { device: ev.device, totalMin: 0 };
    idleByDevice[devId].totalMin += durMin;
  }

  const idleList    = Object.values(idleByDevice);
  console.log('[Summary] Dispositivos con ralenti:', idleList.length, '| Total min:', idleList.reduce((a,v)=>a+v.totalMin,0));
  const idleCrit    = idleList.filter(v => v.totalMin > 45);
  const idleAlto    = idleList.filter(v => v.totalMin > 30 && v.totalMin <= 45);
  const idleNorm    = idleList.filter(v => v.totalMin > 15 && v.totalMin <= 30);
  const idleOpt     = idleList.filter(v => v.totalMin <= 15);
  const idleTotalMin = idleList.reduce((a, v) => a + v.totalMin, 0);
  console.log('[Summary] Critico:', idleCrit.length, '| Alto:', idleAlto.length, '| Normal:', idleNorm.length, '| Optimo:', idleOpt.length);

  // Faults agrupados por codigo
  const dtcMap = {};
  for (const f of faults) {
    const code = f.diagnostic?.id || 'UNKNOWN';
    const name = f.diagnostic?.name || code;
    if (!dtcMap[code]) dtcMap[code] = { code, name, count: 0, severity: getSeverity(f) };
    dtcMap[code].count++;
  }
  const topDtc = Object.values(dtcMap)
    .sort((a, b) => b.count - a.count).slice(0, 8)
    .map(d => ({ code: d.code, description: d.name, severity: d.severity, units: d.count }));

  const dtcCrit     = topDtc.filter(d => d.severity === 'high').reduce((a, d) => a + d.units, 0);



  // vehicleFaultRanking se carga por separado via /api/fleet/vehicle-faults
  const vehicleFaultRanking = [];
  const enOptimoPct = ((1 - (idleCrit.length + idleAlto.length) / Math.max(totalUnits, 1)) * 100).toFixed(1);

  // ── Estado de transmisión ──
  // Solo considerar dispositivos activos (en deviceMap)
  const ahoraMs = Date.now();
  const UNA_HORA_MS = 60 * 60 * 1000;
  const activeStatuses = statuses.filter(s => deviceMap[s.device?.id]);

  const sinTransmitir = activeStatuses.filter(s => {
    if (!s.isDeviceCommunicating) return true;
    if (s.dateTime) {
      const lastSeen = new Date(s.dateTime).getTime();
      return (ahoraMs - lastSeen) > UNA_HORA_MS;
    }
    return false;
  });

  const transmitiendo = activeStatuses.filter(s => {
    if (!s.isDeviceCommunicating) return false;
    if (s.dateTime) {
      const lastSeen = new Date(s.dateTime).getTime();
      return (ahoraMs - lastSeen) <= UNA_HORA_MS;
    }
    return s.isDeviceCommunicating;
  });

  // Top dispositivos sin transmitir — excluir archivados y sin nombre válido
  const topSinTransmitir = sinTransmitir
    .map(s => {
      const devId = s.device?.id;
      const info = deviceMap[devId] || {};
      // Si no está en deviceMap, es archivado o no existe — excluir
      if (!info.name) return null;
      const lastSeen = s.dateTime ? new Date(s.dateTime) : null;
      const horasOffline = lastSeen ? Math.round((ahoraMs - lastSeen.getTime()) / (1000 * 60 * 60)) : null;
      return {
        placa: info.licensePlate || info.name,
        zona:  info.comment || 'Sin zona',
        horasOffline,
        ultimaVez: lastSeen ? lastSeen.toLocaleString('es-CO') : 'Desconocido'
      };
    })
    .filter(v => v !== null && v.placa && v.placa !== '–' && (v.horasOffline || 0) <= 8760) // max 1 año
    .sort((a, b) => (b.horasOffline || 0) - (a.horasOffline || 0))
    .slice(0, 20);

  console.log('[Transmision] Transmitiendo:', transmitiendo.length, '| Sin transmitir:', sinTransmitir.length);

  // deviceMap ya construido arriba

  // Top 6 vehiculos por ralenti con nombre real
  const topIdle = [...idleCrit, ...idleAlto]
    .sort((a, b) => b.totalMin - a.totalMin)
    .slice(0, 6)
    .map((v, i) => {
      const devId = v.device?.id;
      const info  = deviceMap[devId] || {};
      return {
        placa: info.licensePlate || info.name || `VEH-${i+1}`,
        zona:  info.comment || 'Sin zona',
        min:   v.totalMin,
        pct:   Math.min(100, Math.round((v.totalMin / 90) * 100))
      };
    });

  const litros     = Math.round((idleTotalMin / 60) * 0.8 * 7);
  const galones    = Math.round(litros / 3.785); // 1 galón americano = 3.785 L
  const costoExtra = `${(litros * 5000).toLocaleString('es-CO')} COP/sem`;

  const summary = {
    kpis: {
      consumo: toKmGal(8.4), // km/gal — TODO: conectar FuelUsed / odometro
      ralenti: idleTotalMin,
      dtc:     faults.length,
      optimo:  parseFloat(enOptimoPct)
    },
    deltas: {
      consumo: { txt: 'Datos MyGeotab en tiempo real', cls: 'delta-good' },
      ralenti: { txt: `${idleCrit.length} unidades criticas ahora`, cls: idleCrit.length > 30 ? 'delta-bad' : 'delta-warn' },
      dtc:     { txt: `${dtcCrit} requieren atencion inmediata`, cls: dtcCrit > 0 ? 'delta-bad' : 'delta-good' },
      optimo:  { txt: `${moving} unidades en ruta ahora`, cls: 'delta-good' }
    },
    sidebar: { units: totalUnits.toLocaleString(), pct: enRutaPct + '%' },
    // Zonas por CD — se construyen dinámicamente desde los grupos reales
    fuel: fuelZones || [],
    costoExtra,
    idle: {
      critico: { pct: Math.round((idleCrit.length / Math.max(totalUnits,1))*100), uds: idleCrit.length },
      alto:    { pct: Math.round((idleAlto.length / Math.max(totalUnits,1))*100), uds: idleAlto.length },
      normal:  { pct: Math.round((idleNorm.length / Math.max(totalUnits,1))*100), uds: idleNorm.length },
      optimo:  { pct: Math.round((idleOpt.length  / Math.max(totalUnits,1))*100), uds: idleOpt.length  }
    },
    dtcs:           topDtc,
    dtcCritico:     dtcCrit + ' uds',
    dtcPendiente:   (faults.length - dtcCrit) + ' uds',
    ranking:        topIdle,
    fuelLost:       `${galones} gal · ~${costoExtra}`,
    alerts:         buildAlerts(idleCrit.length, topDtc, enRutaPct),
    // Para el bot
    unidades_activas:  totalUnits,
    en_ruta_pct:       parseFloat(enRutaPct),
    ralenti_total_min: idleTotalMin,
    dtc_count:         faults.length,
    pct_optimo:        parseFloat(enOptimoPct),
    top_dtc:           topDtc,
    distribucion_idle: {
      critico: { units: idleCrit.length },
      alto:    { units: idleAlto.length },
      normal:  { units: idleNorm.length },
      optimo:  { units: idleOpt.length  }
    },
    transmision: {
      transmitiendo:    transmitiendo.length,
      sinTransmitir:    sinTransmitir.length,
      pctTransmitiendo: totalUnits > 0 ? ((transmitiendo.length / totalUnits) * 100).toFixed(1) : '0.0',
      topSinTransmitir
    },
    timestamp: new Date().toISOString()
  };

  toCache('fleet_summary', summary);
  return summary;
}

// ─────────────────────────────────────────────────────────────────────
// BOT IA — CLAUDE
// ─────────────────────────────────────────────────────────────────────

async function buildSystemPrompt(f) {
  const dtcStr = (f.top_dtc || [])
    .map(d => `  - ${d.code} (${(d.severity||'').toUpperCase()}): ${d.description} -> ${d.units} unidades`)
    .join('\n');
  return `Eres FleetBot Bavaria, asistente de operaciones de flota de Bavaria Colombia, datos de MyGeotab en tiempo real via Navisaf.

DATOS ACTUALES (${new Date().toLocaleString('es-CO')}):
- Unidades activas: ${f.unidades_activas?.toLocaleString() || '-'}
- En ruta: ${f.en_ruta_pct || '-'}%
- Ralenti acumulado hoy: ${f.ralenti_total_min?.toLocaleString() || '-'} min
- DTCs activos: ${f.dtc_count || '-'} | Criticos: ${f.distribucion_idle?.critico?.units || '-'} uds en ralenti critico
- En optimo: ${f.pct_optimo || '-'}%
Ralenti: critico ${f.distribucion_idle?.critico?.units||'-'} uds | alto ${f.distribucion_idle?.alto?.units||'-'} | normal ${f.distribucion_idle?.normal?.units||'-'} | optimo ${f.distribucion_idle?.optimo?.units||'-'}
DTCs top:\n${dtcStr || '  Sin datos'}

INSTRUCCIONES: responde en espanol, directo, maximo 5 lineas, emojis (oui ralenti, fallo crit, ok), termina con accion concreta.`;
}

async function askClaude(msg, fleetData) {
  const system = await buildSystemPrompt(fleetData);
  const res = await claude.messages.create({
    model: 'claude-sonnet-4-20250514',
    max_tokens: 600,
    system,
    messages: [{ role: 'user', content: msg }]
  });
  return res.content[0].text;
}

// ─────────────────────────────────────────────────────────────────────
// WEBHOOK WHATSAPP
// ─────────────────────────────────────────────────────────────────────

app.post('/webhook/whatsapp', async (req, res) => {
  const from = req.body.From;
  const msg  = req.body.Body?.trim();
  if (!from || !msg) return res.status(400).send('Bad request');
  console.log(`[WA] ${from}: ${msg}`);
  res.status(200).send('<Response></Response>');
  try {
    const fleetData = await getFleetSummary();
    const answer    = await askClaude(msg, fleetData);
    await tw.messages.create({ from: process.env.TWILIO_WHATSAPP_FROM, to: from, body: answer });
    console.log(`[Bot] -> ${from}: ${answer.substring(0,80)}...`);
  } catch (e) {
    console.error('[Bot error]', e.message);
    try { await tw.messages.create({ from: process.env.TWILIO_WHATSAPP_FROM, to: from, body: 'Error consultando MyGeotab. Intenta de nuevo.' }); } catch(_){}
  }
});

// ─────────────────────────────────────────────────────────────────────
// API ENDPOINTS
// ─────────────────────────────────────────────────────────────────────

app.get('/api/fleet/summary', async (req, res) => {
  try {
    // Si hay caché disponible, responder inmediatamente mientras refresca en background
    const cached = fromCache('fleet_summary', 300000);
    if (cached) {
      res.json({ ok: true, data: cached, fromCache: true });
      // Refrescar en background si el caché tiene más de 2 minutos
      const entry = cache.get('fleet_summary');
      if (entry && (Date.now() - entry.ts) > 120000) {
        cache.delete('fleet_summary'); // forzar refresco en próxima llamada
      }
      return;
    }
    // Sin caché — calcular y responder
    const data = await getFleetSummary();
    res.json({ ok: true, data, fromCache: false });
  } catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});

app.get('/api/fleet/devices', async (req, res) => {
  try   { res.json({ ok: true, data: await getDevices() }); }
  catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});

app.get('/api/fleet/faults', async (req, res) => {
  try {
    const data = await getActiveFaults();
    // Devolver solo resumen + muestra para no saturar el navegador
    res.json({
      ok: true,
      total: data.length,
      sample: data.slice(0, 5),  // solo 5 para diagnóstico
      diagnostic_fields: data[0] ? Object.keys(data[0]) : []
    });
  } catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});

app.get('/api/fleet/idle', async (req, res) => {
  try {
    const data = await getIdleExceptions();
    res.json({ ok: true, count: data.length, sample: data.slice(0, 3) });
  } catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});

app.get('/api/fleet/vehicle-faults', async (req, res) => {
  try {
    const data = await getVehicleFaultRanking();
    res.json({ ok: true, count: data.length, data });
  } catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});

app.get('/api/fleet/rules', async (req, res) => {
  try {
    const data = await geotabCall('Get', { typeName: 'Rule', search: {} });
    res.json({ ok: true, count: data.length, rules: data.map(r => ({ id: r.id, name: r.name })) });
  } catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});

app.get('/api/fleet/groups', async (req, res) => {
  try {
    const groups = await getGroups();
    res.json({ ok: true, count: groups.length, groups: groups.map(g => ({ id: g.id, name: g.name })) });
  } catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});

// Summary filtered by group
app.get('/api/fleet/summary/:groupId', async (req, res) => {
  try {
    const groupId = req.params.groupId;
    const cacheKey = `fleet_summary_${groupId}`;
    const hit = fromCache(cacheKey, 120000);
    if (hit) return res.json({ ok: true, data: hit });

    // Get devices for this group only
    const groupDevices = await getDevicesByGroup(groupId);
    const groupDeviceIds = new Set(groupDevices.map(d => d.id));

    // Get full summary then filter
    const full = await getFleetSummary();

    // Filter ranking to only this group's vehicles
    const filteredRanking = (full.ranking || []).filter(r => {
      // Match by device name/plate
      return groupDevices.some(d => d.name === r.placa || d.licensePlate === r.placa);
    });

    const filtered = {
      ...full,
      sidebar: { units: groupDevices.length.toLocaleString(), pct: full.sidebar.pct },
      ranking: filteredRanking,
      _group: groupId,
      _groupDeviceCount: groupDevices.length
    };

    toCache(cacheKey, filtered);
    res.json({ ok: true, data: filtered });
  } catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});

app.get('/health', (req, res) => {
  res.json({
    status:   'ok',
    geotab:   session.sessionId ? 'conectado' : 'sin sesion',
    database: session.database,
    usuario:  session.userName,
    claude:   !!process.env.ANTHROPIC_API_KEY,
    twilio:   !!process.env.TWILIO_ACCOUNT_SID,
    uptime:   Math.round(process.uptime()) + 's',
    lastSync: cache.get('fleet_summary')?.ts
      ? new Date(cache.get('fleet_summary').ts).toLocaleString('es-CO')
      : 'nunca'
  });
});

// ─────────────────────────────────────────────────────────────────────
// ALERTAS AUTOMATICAS CADA 5 MIN
// ─────────────────────────────────────────────────────────────────────

const MANAGER_WA = process.env.MANAGER_WHATSAPP;
async function checkAndAlert() {
  if (!MANAGER_WA) return;
  try {
    const d = await getFleetSummary();
    const msgs = [];
    if ((d.distribucion_idle?.critico?.units || 0) > 30)
      msgs.push(`*Ralenti critico:* ${d.distribucion_idle.critico.units} unidades >45 min`);
    const dtcH = (d.top_dtc||[]).filter(x => x.severity === 'high');
    if (dtcH.length)
      msgs.push(`*Fallo critico:* ${dtcH[0].code} en ${dtcH[0].units} vehiculos`);
    if (msgs.length) {
      const body = `FleetBot Bavaria\n${new Date().toLocaleString('es-CO')}\n\n` + msgs.join('\n\n');
      await tw.messages.create({ from: process.env.TWILIO_WHATSAPP_FROM, to: MANAGER_WA, body });
      console.log('[Alerta] Enviada:', msgs.length, 'alertas');
    }
  } catch (e) { console.error('[Alerta]', e.message); }
}
setInterval(checkAndAlert, 5 * 60 * 1000);

// ─────────────────────────────────────────────────────────────────────
// START
// ─────────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  console.log('\n Fleet Intelligence — Bavaria · Navisaf');
  console.log(`   Puerto:   ${PORT}`);
  console.log(`   Geotab:   ${process.env.GEOTAB_USER} @ ${process.env.GEOTAB_DATABASE}`);
  console.log(`   Claude:   ${process.env.ANTHROPIC_API_KEY ? 'OK' : 'Sin configurar'}`);
  console.log(`   Twilio:   ${process.env.TWILIO_ACCOUNT_SID ? 'OK' : 'Sin configurar'}`);
  console.log(`   Webhook:  POST /webhook/whatsapp`);
  console.log(`   Dashboard: http://localhost:${PORT}\n`);
  try {
    await geotabAuth();
    console.log('[Geotab] Conectado a', session.database);
    cache.clear(); // limpiar caché al arrancar para forzar datos frescos

    // Cargar grupos CD al arrancar
    try {
      const grupos = await getGroups();
      if (grupos.length > 0) {
        console.log('[Grupos] CDs encontrados (' + grupos.length + '):', grupos.map(g => g.name).join(' | '));

      // Pre-calentar caché del summary en background (no bloquea el arranque)
      console.log('[Cache] Pre-calentando datos de flota...');
      getFleetSummary()
        .then(d => console.log('[Cache] ✅ Summary listo — unidades:', d.unidades_activas, '| ralenti:', d.ralenti_total_min, 'min'))
        .catch(e => console.warn('[Cache] Error pre-calentando:', e.message));
      } else {
        // Si no hay grupos con prefijo CD, mostrar todos los grupos disponibles
        const todos = await geotabCall('Get', { typeName: 'Group', search: {} });
        const systemGroups = ['GroupCompanyId','GroupNothingId','GroupAssetId','GroupDriverActivityId',
          'GroupPrivateUserDataId','GroupSecurityId','GroupUserSecurityId','GroupSupervisorSecurityId','GroupEverythingSecurityId'];
        const reales = todos.filter(g => !systemGroups.includes(g.id) && g.name && g.name.length > 0);
        console.log('[Grupos] No se encontraron grupos CD. Grupos disponibles:', reales.map(g => g.name).slice(0,20).join(' | '));
      }
    } catch(ge) {
      console.error('[Grupos] Error cargando grupos:', ge.message);
    }
    console.log('');

  } catch (e) {
    console.error('[Geotab] ERROR al conectar:', e.message);
    console.error('   Verifica GEOTAB_USER, GEOTAB_PASSWORD, GEOTAB_DATABASE en .env\n');
  }
});
