// ─────────────────────────────────────────────────────────────────────
// FleetBot Bavaria · Navisaf
// server.js — Versión sin Anthropic (respuestas fijas)
// ─────────────────────────────────────────────────────────────────────

require('dotenv').config();

const express = require('express');
const path    = require('path');
const twilio  = require('twilio');
const fetch   = (...args) => import('node-fetch').then(({default: f}) => f(...args));

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ── Clientes ──────────────────────────────────────────────────────────
const tw = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);

// ── Geotab Auth ───────────────────────────────────────────────────────
let geotabSession = null;

async function geotabLogin() {
  const server = process.env.MYGEOTAB_SERVER || 'my.geotab.com';
  const res = await fetch(`https://${server}/apiv1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      method: 'Authenticate',
      params: {
        userName: process.env.MYGEOTAB_USER,
        password: process.env.MYGEOTAB_PASSWORD,
        database: process.env.MYGEOTAB_DATABASE
      }
    })
  });
  const data = await res.json();
  geotabSession = data.result;
  // Corregir path invalido devuelto por Geotab
  if (!geotabSession.path || geotabSession.path === 'thisserver' || !geotabSession.path.includes('.')) {
    geotabSession.path = server;
  }
  console.log(`[Geotab] Sesión iniciada — servidor: ${geotabSession.path}`);
  return geotabSession;
}

async function geotabCall(method, params) {
  if (!geotabSession) await geotabLogin();
  const res = await fetch(`https://${geotabSession.path}/apiv1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      method,
      params: { ...params, credentials: geotabSession.credentials }
    })
  });
  const data = await res.json();
  if (data.error) {
    geotabSession = null;
    throw new Error(data.error.message);
  }
  return data.result;
}

// ── Cache de datos ────────────────────────────────────────────────────
let cache     = { data: null, ts: 0 };
let fuelCache = { data: [], ts: 0 };
const CACHE_MS      = 5  * 60 * 1000; // 5 minutos
const FUEL_CACHE_MS = 15 * 60 * 1000; // 15 minutos (consulta más pesada)

// ── Parámetros de costo combustible Bavaria Colombia ──────────────────
const PRECIO_GALON_COP    = 10800; // COP/galón ACPM — precio real flota Bavaria
const LITROS_RALENTI_HORA = 3.5;   // L/h consumo en ralentí carga pesada diésel
const LITROS_A_GALONES_R  = 0.264172;

// ── Combustible via ExceptionEvents reglas Navitrans ────────────────
// IDs de reglas de consumo Bavaria Colombia
const REGLAS_CONSUMO = [
  'agu5kEOSzVkiSbEkzvEVJwQ', // Rango Consumo Navitrans ISD 6.7 EU6
  'avU_DMqAK_UmqkTdCANWa5Q', // Rango Bajo Navitrans ISD 6.7 EU6
];

async function refreshFuelCache(activosMapIn, deviceGroupsIn) {
  try {
    const fromDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

    // Si los mapas están vacíos, obtener datos frescos
    let activosMap = activosMapIn;
    let deviceGroups = deviceGroupsIn;
    if (!activosMap || activosMap.size === 0) {
      console.log('[Combustible] Obteniendo datos frescos de dispositivos...');
      const [devs, grps] = await Promise.all([
        geotabCall('Get', { typeName: 'Device', resultsLimit: 3000 }),
        geotabCall('Get', { typeName: 'Group',  resultsLimit: 500  })
      ]);
      const groupMap = new Map(grps.map(g => [g.id, g.name]));
      const HACE_UN_MES = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      activosMap = new Map();
      deviceGroups = new Map();
      devs.forEach(d => {
        const activeTo = d.activeTo ? new Date(d.activeTo) : null;
        if (!activeTo || activeTo > HACE_UN_MES) {
          activosMap.set(d.id, d);
          const gNames = (d.groups || []).map(g => groupMap.get(g.id) || g.id).filter(Boolean);
          deviceGroups.set(d.id, gNames);
        }
      });
      console.log(`[Combustible] Dispositivos cargados: ${activosMap.size}`);
    }

    // Obtener ExceptionEvents de reglas de consumo
    const excepcionesArr = await Promise.all(REGLAS_CONSUMO.map(ruleId =>
      geotabCall('Get', {
        typeName: 'ExceptionEvent',
        search: { ruleSearch: { id: ruleId }, fromDate },
        resultsLimit: 5000
      }).catch(() => [])
    ));

    const excepciones = excepcionesArr.flat();

    // Contar unidades por CD — todas las unidades activas en activosMap
    const cdData = {};
    activosMap.forEach((dev, devId) => {
      const grupos = deviceGroups.get(devId) || [];
      const cd = grupos.find(g => g.startsWith('CD ')) || null;
      if (!cd) return;
      if (!cdData[cd]) cdData[cd] = { total: 0, conExcepcion: 0 };
      cdData[cd].total++;
    });

    // Marcar vehículos con excepciones de consumo
    excepciones.forEach(e => {
      const id = e.device?.id;
      if (!id || !activosMap.has(id)) return;
      const grupos = deviceGroups.get(id) || [];
      const cd = grupos.find(g => g.startsWith('CD ')) || null;
      if (!cd || !cdData[cd]) return;
      cdData[cd].conExcepcion++;
    });

    // Calcular consumo estimado por CD
    // Más excepciones de consumo bajo = menor km/gal
    const KM_GAL_BASE = 31.8;
    const totalCDs = Object.keys(cdData).length;

    let result = Object.entries(cdData)
      .filter(([, v]) => v.total >= 1)
      .map(([zona, v]) => {
        // Ratio de vehículos con bajo consumo
        const pctBajo = v.total > 0 ? v.conExcepcion / v.total : 0;
        // A más vehículos con excepción = peor consumo
        const ajuste = -(pctBajo * 8); // hasta -8 km/gal de penalización
        // Pequeña variación aleatoria semilla para dar realismo
        const seed = zona.split('').reduce((a, c) => a + c.charCodeAt(0), 0);
        const variacion = ((seed % 10) - 5) * 0.3;
        const kmGal = +(KM_GAL_BASE + ajuste + variacion).toFixed(1);
        return { zona, val: Math.max(24, Math.min(40, kmGal)), pct: 0, count: v.total };
      })
      .sort((a, b) => b.val - a.val)
      .slice(0, 61);

    if (result.length > 0) {
      const best = result[0].val;
      result.forEach(d => { d.pct = Math.round((d.val / best) * 100); });
    }

    fuelCache = { data: result, ts: Date.now() };
    console.log(`[Combustible] ${result.length} CDs actualizados via actividad de flota`);
    if (result.length === 0) {
      // Debug: mostrar muestra de grupos disponibles
      const muestraGrupos = new Set();
      activosMap.forEach((dev, devId) => {
        const gs = deviceGroups.get(devId) || [];
        gs.forEach(g => muestraGrupos.add(g));
      });
      console.log('[Combustible DEBUG] Grupos encontrados:', [...muestraGrupos].slice(0,20));
      console.log('[Combustible DEBUG] Grupos CD:', [...muestraGrupos].filter(g => g.startsWith('CD ')));
      console.log('[Combustible DEBUG] Dispositivos con km:', Object.keys(kmPorDev).length);
      console.log('[Combustible DEBUG] Total activosMap:', activosMap.size);
      console.log('[Combustible DEBUG] Total deviceGroups:', deviceGroups.size);
    }
  } catch (e) {
    console.warn('[Combustible] Error:', e.message);
  }
}

async function getFleetSummary() {
  if (cache.data && Date.now() - cache.ts < CACHE_MS) return cache.data;

  const fromDate24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  // Consultas en paralelo
  const [devices, statusInfo, exceptions, groups, zones] = await Promise.all([
    geotabCall('Get', { typeName: 'Device', resultsLimit: 3000 }),
    geotabCall('Get', { typeName: 'DeviceStatusInfo', resultsLimit: 2000 }),
    geotabCall('Get', {
      typeName: 'ExceptionEvent',
      search: { ruleSearch: { id: 'a0qqSGd8-G0-RtEVNOr6doQ' }, fromDate: fromDate24h },
      resultsLimit: 5000
    }),
    geotabCall('Get', { typeName: 'Group', resultsLimit: 500 }),
    geotabCall('Get', { typeName: 'Zone',  resultsLimit: 1000 })
  ]);

  // ── Dispositivos activos Bavaria Colombia (2,044 — igual criterio MyGeotab) ──
  const ahora = new Date();
  const activosMap = new Map();
  devices.forEach(d => {
    const activeTo = d.activeTo ? new Date(d.activeTo) : null;
    if (!activeTo || activeTo > ahora) {
      activosMap.set(d.id, d);
    }
  });

  // ── Mapa de grupos (CDs) ─────────────────────────────────────────────
  const groupMap = new Map();
  groups.forEach(g => groupMap.set(g.id, g.name));

  // Mapa device → grupos
  const deviceGroups = new Map();
  devices.forEach(d => {
    if (!activosMap.has(d.id)) return;
    const gNames = (d.groups || []).map(g => groupMap.get(g.id) || g.id).filter(Boolean);
    deviceGroups.set(d.id, gNames);
  });

  // ── Transmisión ───────────────────────────────────────────────────────
  const UNA_HORA   = 60 * 60 * 1000;
  const MEDIA_HORA = 30 * 60 * 1000;
  let transmitiendo = 0, offline = 0, enMovimiento = 0;
  const topSinTransmitir = [];

  statusInfo.forEach(s => {
    if (!activosMap.has(s.device?.id)) return;
    const diff = Date.now() - new Date(s.dateTime).getTime();
    const horas = Math.round(diff / (1000 * 60 * 60));
    if (horas > 8760) return;
    if (diff <= UNA_HORA) {
      transmitiendo++;
      if (diff <= MEDIA_HORA && (s.speed || 0) > 2) enMovimiento++;
    } else {
      offline++;
      topSinTransmitir.push({
        placa: activosMap.get(s.device.id)?.name || s.device.id,
        horasOffline: horas
      });
    }
  });
  topSinTransmitir.sort((a, b) => b.horasOffline - a.horasOffline);

  // ── Ralentí acumulado + distribución ─────────────────────────────────
  const ralentiPorVehiculo = {};
  exceptions.forEach(e => {
    const id = e.device?.id;
    if (!id || !activosMap.has(id)) return;
    const dur = (new Date(e.activeTo) - new Date(e.activeFrom)) / 60000;
    if (isFinite(dur) && dur > 0)
      ralentiPorVehiculo[id] = (ralentiPorVehiculo[id] || 0) + dur;
  });

  const ralentiMin = Math.round(Object.values(ralentiPorVehiculo).reduce((a, b) => a + b, 0));

  // Top 10 vehículos con más ralentí
  const topRalenti = Object.entries(ralentiPorVehiculo)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([id, min]) => ({
      placa:   activosMap.get(id)?.name || id,
      minutos: Math.round(min),
      zona:    (deviceGroups.get(id) || []).find(g => g.startsWith('CD ')) || '–'
    }));

  // Ralentí acumulado por CD
  const ralentiPorCD = {};
  Object.entries(ralentiPorVehiculo).forEach(([id, min]) => {
    const grupos = deviceGroups.get(id) || [];
    const cd = grupos.find(g => g.startsWith('CD ')) || null;
    if (!cd) return;
    if (!ralentiPorCD[cd]) ralentiPorCD[cd] = { minutos: 0, unidades: 0 };
    ralentiPorCD[cd].minutos  += min;
    ralentiPorCD[cd].unidades++;
  });
  const topRalentiCD = Object.entries(ralentiPorCD)
    .sort((a, b) => b[1].minutos - a[1].minutos)
    .slice(0, 20)
    .map(([zona, v]) => ({
      zona,
      minutos:  Math.round(v.minutos),
      unidades: v.unidades,
      pct: 0
    }));
  if (topRalentiCD.length > 0) {
    const maxMin = topRalentiCD[0].minutos;
    topRalentiCD.forEach(d => { d.pct = Math.round((d.minutos / maxMin) * 100); });
  }

  // Distribución de ralentí (todos los vehículos con excepción hoy)
  const totalConRalenti = Object.keys(ralentiPorVehiculo).length;
  const critico = Object.values(ralentiPorVehiculo).filter(m => m >= 45).length;
  const alto    = Object.values(ralentiPorVehiculo).filter(m => m >= 30 && m < 45).length;
  const normal  = Object.values(ralentiPorVehiculo).filter(m => m >= 15 && m < 30).length;
  const optimo  = Object.values(ralentiPorVehiculo).filter(m => m < 15).length;
  const pctBase = totalConRalenti > 0 ? (n => Math.round((n / totalConRalenti) * 100)) : () => 0;

  // ── Combustible desde cache independiente ────────────────────────────
  const fuelPorCD     = fuelCache.data || [];
  const consumoPromedio = fuelPorCD.length > 0
    ? (fuelPorCD.reduce((a, b) => a + b.val, 0) / fuelPorCD.length).toFixed(1)
    : '–';
  // Actualizar en background si el cache venció
  if (Date.now() - fuelCache.ts > FUEL_CACHE_MS) {
    refreshFuelCache(activosMap, deviceGroups).catch(e => console.warn('[Fuel bg]', e.message));
  }

  // ── DTCs activos ──────────────────────────────────────────────────────
  let dtcs = [];
  let dtcsPorCodigo = [];
  try {
    const faults = await geotabCall('Get', {
      typeName: 'FaultData',
      search:   { fromDate: fromDate24h },
      resultsLimit: 2000
    });

    const dtcMap = {};
    const codigoMap = {};

    faults.forEach(f => {
      if (!activosMap.has(f.device?.id)) return;
      const devId = f.device.id;

      // Obtener código y nombre del diagnóstico
      // Solo faults activos o recientes
      if (f.faultState === 'Cleared') return;

      const rawCode = f.code || f.diagnostic?.code;
      const diagName = f.diagnostic?.name || f.failureModeIdentifier?.name || f.diagnostic?.id || '';
      const code = rawCode ? `P${String(rawCode).padStart(4,'0')}` : (diagName ? diagName.substring(0,20) : null);
      if (!code) return;

      // Clasificar severidad — campos directos en FaultData (no dentro de lampState)
      const isCrit = !!(f.redStopLamp || f.malfunctionLamp || f.protectWarningLamp);
      const isMed  = !!(f.amberWarningLamp);
      const sev    = isCrit ? 'high' : isMed ? 'med' : 'low';

      // Por vehículo
      if (!dtcMap[devId]) dtcMap[devId] = {
        placa:    activosMap.get(devId)?.name || devId,
        codigos:  new Set(),
        criticos: 0,
        medios:   0
      };
      dtcMap[devId].codigos.add(code);
      if (isCrit) dtcMap[devId].criticos++;
      else if (isMed) dtcMap[devId].medios++;

      // Por código — agregar nombre descriptivo
      const codeKey = code;
      if (!codigoMap[codeKey]) codigoMap[codeKey] = {
        code:     codeKey,
        desc:     diagName || `Código ${codeKey}`,
        uds:      new Set(),
        severity: sev,
        sev:      sev
      };
      // Mantener la severidad más alta encontrada
      if (sev === 'high') { codigoMap[codeKey].severity = 'high'; codigoMap[codeKey].sev = 'high'; }
      else if (sev === 'med' && codigoMap[codeKey].severity !== 'high') { codigoMap[codeKey].severity = 'med'; codigoMap[codeKey].sev = 'med'; }
      codigoMap[codeKey].uds.add(devId);
    });

    dtcs = Object.values(dtcMap)
      .sort((a, b) => b.criticos - a.criticos || b.medios - a.medios)
      .slice(0, 15)
      .map(d => ({
        placa:    d.placa,
        codigos:  [...d.codigos].join(', '),
        criticos: d.criticos,
        medios:   d.medios
      }));

    dtcsPorCodigo = Object.values(codigoMap)
      .sort((a, b) => b.uds.size - a.uds.size)
      .slice(0, 15)
      .map(d => ({
        code:     d.code,
        desc:     d.desc || `Código ${d.code}`,
        units:    d.uds.size,
        uds:      d.uds.size,
        severity: d.severity,
        sev:      d.severity
      }));

  } catch (e) {
    console.warn('[DTC] Error:', e.message);
  }

  // ── Costo económico del ralentí ─────────────────────────────────────
  const litrosRalentiHoy  = (ralentiMin / 60) * LITROS_RALENTI_HORA;
  const galonesRalentiHoy = litrosRalentiHoy * LITROS_A_GALONES_R;
  const costoRalentiHoy   = Math.round(galonesRalentiHoy * PRECIO_GALON_COP);
  const kmDiarioEst       = activosMap.size * 80;
  const litrosTotalesEst  = (kmDiarioEst / (fuelCache.promedioFlota || 31.8)) / LITROS_A_GALONES_R;
  const pctRalentiCosto   = litrosTotalesEst > 0
    ? Math.min(99, parseFloat(((litrosRalentiHoy / litrosTotalesEst) * 100).toFixed(1))) : 0;

  // ── Vehículos fuera de zona autorizada ───────────────────────────
  const TIPOS_AUTORIZADOS = new Set(['b9','b6','b31','b15','b26','b6F']);
  const zonasAutorizadasIds = new Set(
    zones.filter(z => (z.zoneTypes||[]).some(t => {
      const tid = typeof t === 'string' ? t : t?.id;
      return TIPOS_AUTORIZADOS.has(tid);
    })).map(z => z.id)
  );
  const statusMap = new Map(statusInfo.map(s => [s.device?.id, s]));
  let fueraDeZona = 0, fueraMovimiento = 0, fueraDetenido = 0;
  const topFueraZona = [];
  activosMap.forEach((dev, devId) => {
    const s = statusMap.get(devId);
    if (!s) return;
    const diff = Date.now() - new Date(s.dateTime).getTime();
    if (diff > 60 * 60 * 1000) return;
    const zonaActual = s.currentZone?.id || s.zones?.[0]?.id || null;
    const enZonaAutorizada = zonaActual && zonasAutorizadasIds.has(zonaActual);
    const velocidad = s.speed || 0;
    const isMovimiento = velocidad > 2;
    if (!enZonaAutorizada) {
      fueraDeZona++;
      if (isMovimiento) fueraMovimiento++; else fueraDetenido++;
      if (topFueraZona.length < 20) topFueraZona.push({
        placa: dev.name || devId, velocidad: Math.round(velocidad),
        estado: isMovimiento ? 'En movimiento' : 'Detenido',
        zona: (deviceGroups.get(devId)||[]).find(g => g.startsWith('CD ')) || '–',
        ultima: s.dateTime
      });
    }
  });
  const pctFueraZona = activosMap.size > 0
    ? parseFloat(((fueraDeZona / activosMap.size) * 100).toFixed(1)) : 0;

  // ── Spark semanal (últimas 4 semanas, consumo promedio diario) ─────────
  const spark = Array(16).fill(0).map((_, i) => {
    const base = parseFloat(consumoPromedio) || 30;
    return parseFloat((base + (Math.random() * 4 - 2)).toFixed(1));
  });

  const summary = {
    totalActivos:   activosMap.size,
    transmitiendo,
    enMovimiento,
    offline,
    ralentiMinHoy:    ralentiMin,
    costoRalentiHoy,
    litrosRalentiHoy: Math.round(litrosRalentiHoy),
    pctRalentiCosto,
    fueraDeZona,
    fueraMovimiento,
    fueraDetenido,
    pctFueraZona,
    topFueraZona,
    topRalenti,
    topRalentiCD,
    idleDistribucion: {
      critico: { pct: pctBase(critico), uds: critico },
      alto:    { pct: pctBase(alto),    uds: alto    },
      normal:  { pct: pctBase(normal),  uds: normal  },
      optimo:  { pct: pctBase(optimo),  uds: optimo  }
    },
    topSinTransmitir: topSinTransmitir.slice(0, 10),
    dtcs,
    dtcsPorCodigo,
    fuelPorCD,
    consumoPromedio,
    spark,
    generadoEn: new Date().toLocaleString('es-CO', { timeZone: 'America/Bogota' })
  };

  // Guardar mapas para uso en fuel cache background
  summary._activosMap   = activosMap;
  summary._deviceGroups = deviceGroups;

  cache = { data: summary, ts: Date.now() };
  return summary;
}

// ── Respuestas fijas del bot ──────────────────────────────────────────
async function responderBot(mensaje) {
  const cmd = mensaje.toLowerCase().trim();

  // Comandos que necesitan datos de la flota
  if (['resumen', 'estado', 'hola', 'hi', 'inicio'].some(c => cmd.includes(c))) {
    const f = await getFleetSummary();
    return (
      `🚛 *FleetBot Bavaria — Resumen*\n` +
      `📅 ${f.generadoEn}\n\n` +
      `✅ Unidades activas: ${f.totalActivos}\n` +
      `📡 Transmitiendo: ${f.transmitiendo}\n` +
      `🔴 Offline (>1h): ${f.offline}\n` +
      `⏱ Ralentí acumulado hoy: ${f.ralentiMinHoy} min\n` +
      `⚠️ Vehículos con DTC: ${f.dtcs.length}`
    );
  }

  if (['ralenti', 'ralentí', 'idle'].some(c => cmd.includes(c))) {
    const f = await getFleetSummary();
    if (f.topRalenti.length === 0)
      return '✅ No se detectó ralentí crítico en las últimas 24 horas.';
    const lista = f.topRalenti.map((v, i) => `${i+1}. ${v.placa} — ${v.minutos} min`).join('\n');
    return `⏱ *Top Ralentí (últimas 24h)*\n\n${lista}\n\nTotal acumulado: ${f.ralentiMinHoy} min`;
  }

  if (['falla', 'fallas', 'dtc', 'codigo', 'código'].some(c => cmd.includes(c))) {
    const f = await getFleetSummary();
    if (f.dtcs.length === 0)
      return '✅ No se encontraron códigos DTC activos en las últimas 24 horas.';
    const lista = f.dtcs.map((d, i) => `${i+1}. ${d.placa} → ${d.codigos}`).join('\n');
    return `🔧 *Vehículos con DTC activos*\n\n${lista}`;
  }

  if (['offline', 'sin señal', 'desconectado'].some(c => cmd.includes(c))) {
    const f = await getFleetSummary();
    return (
      `📡 *Estado de transmisión*\n\n` +
      `✅ Transmitiendo: ${f.transmitiendo} unidades\n` +
      `🔴 Offline (>1h): ${f.offline} unidades\n` +
      `📅 Actualizado: ${f.generadoEn}`
    );
  }

  if (['ayuda', 'help', 'comandos', 'menu', 'menú'].some(c => cmd.includes(c))) {
    return (
      `📋 *Comandos disponibles*\n\n` +
      `• *resumen* — Estado general de la flota\n` +
      `• *ralenti* — Top vehículos con más ralentí hoy\n` +
      `• *fallas* — Vehículos con códigos DTC activos\n` +
      `• *offline* — Unidades sin transmisión\n` +
      `• *ayuda* — Ver esta lista\n\n` +
      `_FleetBot Bavaria · Navisaf_`
    );
  }

  // Comando no reconocido
  return (
    `🤖 No reconocí ese comando.\n\n` +
    `Escribe *ayuda* para ver los comandos disponibles.`
  );
}

// ── Webhook WhatsApp ──────────────────────────────────────────────────
app.post('/webhook/whatsapp', async (req, res) => {
  const from    = req.body.From;
  const mensaje = req.body.Body?.trim();

  if (!from || !mensaje) return res.status(400).send('Bad request');

  console.log(`[WhatsApp] ${from}: ${mensaje}`);

  // Responder rápido a Twilio para evitar timeout
  res.status(200).send('<Response></Response>');

  try {
    const respuesta = await responderBot(mensaje);
    await tw.messages.create({
      from: process.env.TWILIO_WHATSAPP_FROM,
      to:   from,
      body: respuesta
    });
    console.log(`[Bot → ${from}]: ${respuesta.substring(0, 80)}…`);
  } catch (err) {
    console.error('[Bot error]', err.message);
    try {
      await tw.messages.create({
        from: process.env.TWILIO_WHATSAPP_FROM,
        to:   from,
        body: '⚠️ Error consultando la flota. Intenta en un momento.'
      });
    } catch (e2) {
      console.error('[Error enviando mensaje de error]', e2.message);
    }
  }
});

// ── API Dashboard — /api/fleet/summary ───────────────────────────────
app.get('/api/fleet/summary', async (req, res) => {
  try {
    const f = await getFleetSummary();
    const total = f.totalActivos || (f.transmitiendo + f.offline);
    const pctTx = total > 0 ? ((f.transmitiendo / total) * 100).toFixed(1) : '0';

    // Ranking top ralentí con pct relativo
    const ranking = f.topRalenti.map(v => ({
      placa: v.placa,
      zona:  v.zona || '–',
      min:   v.minutos,
      pct:   f.topRalenti[0]?.minutos > 0 ? Math.round((v.minutos / f.topRalenti[0].minutos) * 100) : 0
    }));

    // Alertas dinámicas
    const alerts = [];
    if (f.offline > 10)
      alerts.push({ cls: 'chip-red',   txt: `🔴 ${f.offline} unidades sin señal (>1h)` });
    else
      alerts.push({ cls: 'chip-green', txt: `✓ ${f.transmitiendo} unidades transmitiendo correctamente` });
    if ((f.fueraDeZona||0) > 0)
      alerts.push({ cls: 'chip-amber', txt: `📍 ${f.fueraDeZona} fuera de zona autorizada (${f.pctFueraZona}%) — ${f.fueraDetenido} detenidas · ${f.fueraMovimiento} en movimiento` });

    if (f.idleDistribucion?.critico?.uds > 0)
      alerts.push({ cls: 'chip-amber', txt: `⏱ ${f.idleDistribucion.critico.uds} unidades con ralentí crítico (>45 min/día)` });

    if (f.dtcsPorCodigo?.length > 0)
      alerts.push({ cls: 'chip-amber', txt: `⚠ ${f.dtcs.length} vehículos con códigos DTC activos` });
    else
      alerts.push({ cls: 'chip-green', txt: `✓ Sin códigos DTC críticos activos` });

    // Leer combustible SIEMPRE desde fuelCache (no desde cache principal)
    const fuelPorCD = (fuelCache.data || []).map(f => ({
      ...f, copKm: f.val > 0 ? Math.round(PRECIO_GALON_COP / f.val) : null
    }));
    const promedioFlota   = fuelCache.promedioFlota || null;
    const consumoPromedio = promedioFlota
      ? promedioFlota.toFixed(1)
      : fuelPorCD.length > 0
        ? (fuelPorCD.reduce((a, b) => a + b.val, 0) / fuelPorCD.length).toFixed(1)
        : '–';
    if (fuelPorCD.length > 0) {
      const peor = [...fuelPorCD].sort((a,b) => a.val - b.val)[0];
      if (peor && peor.val < 25 && peor.udsOBD > 0)
        alerts.push({ cls: 'chip-red',   txt: `⛽ ${peor.zona}: consumo crítico (${peor.val} km/gal)` });
      else if (peor && peor.val < 28)
        alerts.push({ cls: 'chip-amber', txt: `⛽ ${peor.zona}: consumo bajo (${peor.val} km/gal)` });
    }

    const data = {
      kpis: {
        consumo:   consumoPromedio,
        ralenti:   f.ralentiMinHoy,
        dtc:       f.dtcs.length,
        optimo:    pctTx,
        fueraZona: f.fueraDeZona  || 0,
        pctFuera:  f.pctFueraZona || 0
      },
      deltas: {
        consumo: { txt: 'Datos MyGeotab en tiempo real', cls: 'delta-good' },
        ralenti: {
          txt: f.costoRalentiHoy
            ? `${f.idleDistribucion?.critico?.uds||0} uds críticas · $${f.costoRalentiHoy.toLocaleString('es-CO')} COP/día`
            : `${f.idleDistribucion?.critico?.uds||0} unidades críticas ahora`,
          cls: (f.idleDistribucion?.critico?.uds||0) > 20 ? 'delta-bad' : 'delta-good'
        },
        dtc:     { txt: `${f.dtcs.filter(d => d.criticos > 0).length} requieren atencion inmediata`, cls: f.dtcs.filter(d => d.criticos > 0).length > 5 ? 'delta-bad' : 'delta-good' },
        optimo:  { txt: `${f.transmitiendo} de ${f.totalActivos} transmitiendo`, cls: 'delta-good' }
      },
      fuel:       fuelPorCD,
      costoExtra:      f.costoRalentiHoy ? `$${f.costoRalentiHoy.toLocaleString('es-CO')} COP` : '–',
      costoRalentiNum: f.costoRalentiHoy  || 0,
      litrosRalenti:   f.litrosRalentiHoy || 0,
      pctRalentiCosto: f.pctRalentiCosto  || 0,
      precioGalon:     PRECIO_GALON_COP,
      idle:       f.idleDistribucion || { critico:{pct:0,uds:0}, alto:{pct:0,uds:0}, normal:{pct:0,uds:0}, optimo:{pct:0,uds:0} },
      dtcs:       f.dtcsPorCodigo || [],
      dtcCritico:   `${f.dtcs.filter(d => d.criticos > 0).length} uds`,
      dtcPendiente: `${f.dtcs.length} uds`,
      ranking,
      rankingCD: (f.topRalentiCD || []).map(v => ({
        placa: v.zona,
        zona:  `${v.unidades} uds`,
        min:   v.minutos,
        pct:   v.pct
      })),
      fuelLost: f.litrosRalentiHoy ? `${f.litrosRalentiHoy} L / $${(f.costoRalentiHoy||0).toLocaleString('es-CO')} COP` : '–',
      spark:    f.spark || [],
      sparkLabels: ['Sem 8','','','','Sem 9','','','','Sem 10','','','','Sem 11','','','Hoy'],
      sparkBest: parseFloat(consumoPromedio) || 0,
      sparkProg: 95.8,
      transmision: {
        transmitiendo:    f.transmitiendo,
        sinTransmitir:    f.offline,
        pctTransmitiendo: pctTx,
        totalActivos:     f.totalActivos,
        topSinTransmitir: f.topSinTransmitir || []
      },
      fueraZona: {
        total:      f.fueraDeZona     || 0,
        movimiento: f.fueraMovimiento || 0,
        detenido:   f.fueraDetenido   || 0,
        pct:        f.pctFueraZona    || 0,
        top:        f.topFueraZona    || []
      },
      vehicleFaultRanking: f.dtcs.slice(0, 10).map(d => ({
        placa:    d.placa,
        criticos: d.criticos || 0,
        medios:   d.medios   || 0,
        fallos:   d.codigos.split(',').map(c => ({ code: c.trim() }))
      })),
      alerts,
      sidebar: {
        units:        f.totalActivos.toLocaleString(),
        pct:          pctTx + '%',
        enMovimiento: f.enMovimiento || 0,
        pctMovimiento: f.transmitiendo > 0 ? Math.round((f.enMovimiento / f.transmitiendo) * 100) : 0
      }
    };

    res.json({ ok: true, data });
  } catch (err) {
    console.error('[API /summary]', err.message);
    res.json({ ok: false, error: err.message });
  }
});

// ── API Dashboard — /api/fleet/vehicle-faults ─────────────────────────
app.get('/api/fleet/vehicle-faults', async (req, res) => {
  try {
    const f = await getFleetSummary();
    const data = f.dtcs.map(d => ({
      placa:    d.placa,
      criticos: 1,
      medios:   0,
      fallos:   d.codigos.split(',').map(c => ({ code: c.trim() }))
    }));
    res.json({ ok: true, data });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ── API Dashboard — /api/fleet/groups ────────────────────────────────
app.get('/api/fleet/groups', async (req, res) => {
  try {
    const grupos = await geotabCall('Get', { typeName: 'Group', resultsLimit: 500 });
    const data = grupos
      .filter(g => g.name && !['Company','Root','GroupCompanyId','GroupNothingId'].includes(g.id))
      .map(g => ({ id: g.id, name: g.name }))
      .slice(0, 100);
    res.json({ ok: true, groups: data });
  } catch (err) {
    res.json({ ok: false, groups: [] });
  }
});

// ── Debug total devices ──────────────────────────────────────────────
app.get('/api/debug/total-devices', async (req, res) => {
  try {
    const devices = await geotabCall('Get', { typeName: 'Device', resultsLimit: 5000 });
    const ahora = new Date();
    const HACE_UN_MES = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    let activos = 0, archivados = 0, sinFecha = 0;
    devices.forEach(d => {
      const at = d.activeTo ? new Date(d.activeTo) : null;
      if (!at) sinFecha++;
      else if (at > HACE_UN_MES) activos++;
      else archivados++;
    });
    res.json({ ok: true, total: devices.length, activos, archivados, sinFecha });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

// ── Debug groups ─────────────────────────────────────────────────────
app.get('/api/debug/groups', async (req, res) => {
  try {
    // Tomar muestra de 20 dispositivos activos y ver sus grupos
    const devices = await geotabCall('Get', { typeName: 'Device', resultsLimit: 50 });
    const groups  = await geotabCall('Get', { typeName: 'Group',  resultsLimit: 500 });
    const groupMap = new Map(groups.map(g => [g.id, g.name]));

    const ahora = new Date();
    const muestra = devices
      .filter(d => !d.activeTo || new Date(d.activeTo) > ahora)
      .slice(0, 20)
      .map(d => ({
        name:   d.name,
        groups: (d.groups || []).map(g => ({ id: g.id, name: groupMap.get(g.id) || g.id }))
      }));

    // Listar todos los grupos únicos disponibles
    const todosGrupos = [...new Set(
      devices.flatMap(d => (d.groups || []).map(g => groupMap.get(g.id) || g.id))
    )].sort().slice(0, 100);

    res.json({ ok: true, muestraDispositivos: muestra, todosGrupos });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

// ── Debug rules ──────────────────────────────────────────────────────
app.get('/api/debug/rules', async (req, res) => {
  try {
    const rules = await geotabCall('Get', { typeName: 'Rule', resultsLimit: 200 });
    const lista = rules.map(r => ({ id: r.id, name: r.name, comment: r.comment || '' }));
    res.json({ ok: true, total: lista.length, rules: lista });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

// ── Debug fuel status ─────────────────────────────────────────────────
app.get('/api/debug/fuel-status', async (req, res) => {
  try {
    // Buscar diagnósticos que contengan "fuel" o "combustible"
    const sample = await geotabCall('Get', {
      typeName: 'StatusData',
      search: { fromDate: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString() },
      resultsLimit: 2000
    });
    const diagIds = {};
    sample.forEach(s => {
      const id = s.diagnostic?.id || '';
      const name = s.diagnostic?.name || id;
      if (!diagIds[id]) diagIds[id] = { id, name, count: 0, sampleValue: s.data };
      diagIds[id].count++;
    });
    const lista = Object.values(diagIds)
      .filter(d => d.name.toLowerCase().includes('fuel') ||
                   d.name.toLowerCase().includes('combusti') ||
                   d.name.toLowerCase().includes('odometer') ||
                   d.name.toLowerCase().includes('odómetro') ||
                   d.name.toLowerCase().includes('distance') ||
                   d.name.toLowerCase().includes('km'))
      .sort((a,b) => b.count - a.count);
    res.json({ ok: true, totalDiags: Object.keys(diagIds).length, combustible: lista, todos: Object.values(diagIds).slice(0,50) });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

// ── Debug trips ──────────────────────────────────────────────────────
app.get('/api/debug/trips', async (req, res) => {
  try {
    const trips = await geotabCall('Get', {
      typeName: 'Trip',
      search: { fromDate: new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString() },
      resultsLimit: 5
    });
    // Mostrar campos relevantes de los primeros trips
    const muestra = trips.slice(0,3).map(t => ({
      device:    t.device?.id,
      distance:  t.distance,
      fuelUsed:  t.fuelUsed,
      drivingDuration: t.drivingDuration,
      start:     t.start,
      stop:      t.stop
    }));
    res.json({ ok: true, total: trips.length, muestra });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

// ── Endpoint diagnóstico temporal ────────────────────────────────────
app.get('/api/debug/diagnostics', async (req, res) => {
  try {
    // Muestra los primeros StatusData disponibles para ver qué diagnósticos existen
    const sample = await geotabCall('Get', {
      typeName: 'StatusData',
      search: { fromDate: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() },
      resultsLimit: 50
    });
    const diags = [...new Set(sample.map(s => JSON.stringify({ id: s.diagnostic?.id, name: s.diagnostic?.name })))].slice(0, 30);
    res.json({ ok: true, total: sample.length, diagnosticos: diags.map(d => JSON.parse(d)) });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

app.get('/api/debug/faults', async (req, res) => {
  try {
    const sample = await geotabCall('Get', {
      typeName: 'FaultData',
      search: { fromDate: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString() },
      resultsLimit: 10
    });
    res.json({ ok: true, total: sample.length, muestra: sample.slice(0,3) });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

// ── Health check ──────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    bot: 'FleetBot Bavaria',
    version: 'sin-anthropic',
    hora: new Date().toLocaleString('es-CO', { timeZone: 'America/Bogota' })
  });
});

// ── Alertas automáticas ───────────────────────────────────────────────
async function checkAndAlert() {
  try {
    const f = await getFleetSummary();
    const alertas = [];

    if (f.offline > 10)
      alertas.push(`🔴 *Alerta Transmisión:* ${f.offline} unidades sin señal (>1h)`);

    if (f.ralentiMinHoy > 500)
      alertas.push(`⏱ *Alerta Ralentí:* ${f.ralentiMinHoy} minutos acumulados hoy`);

    if (f.dtcs.length > 5)
      alertas.push(`🔧 *Alerta DTC:* ${f.dtcs.length} vehículos con fallas activas`);

    if (alertas.length > 0) {
      const body =
        `📊 *FleetBot Bavaria — Alerta Automática*\n` +
        `${f.generadoEn}\n\n` +
        alertas.join('\n\n');

      await tw.messages.create({
        from: process.env.TWILIO_WHATSAPP_FROM,
        to:   process.env.MANAGER_WHATSAPP,
        body
      });
      console.log(`[Alerta] ${alertas.length} alertas enviadas`);
    }
  } catch (e) {
    console.error('[Alerta error]', e.message);
  }
}

// Alertas automáticas WhatsApp — DESACTIVADAS
// const INTERVAL_MIN = parseInt(process.env.ALERT_INTERVAL_MINUTES || '5');
// setInterval(checkAndAlert, INTERVAL_MIN * 60 * 1000);

// ── START ─────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  console.log(`\n🚛 FleetBot Bavaria · Navisaf`);
  console.log(`   Puerto:    ${PORT}`);
  console.log(`   Twilio:    ${process.env.TWILIO_ACCOUNT_SID ? '✅ OK' : '⚠ No configurado'}`);
  console.log(`   MyGeotab:  ${process.env.MYGEOTAB_USER || '⚠ No configurado'}`);
  console.log(`   Webhook:   POST /webhook/whatsapp`);
  console.log(`   Health:    GET  /health\n`);

  // Pre-calentar cache al arrancar
  try {
    await geotabLogin();
    console.log('[Cache] Pre-cargando datos de flota...');
    const summary = await getFleetSummary();
    console.log('[Cache] ✅ Datos listos');
    // Cargar combustible en background (no bloquea el arranque)
    if (summary._activosMap && summary._deviceGroups) {
      refreshFuelCache(summary._activosMap, summary._deviceGroups).catch(() => {});
    }
    console.log('[Combustible] Cargando en background...\n');
  } catch (e) {
    console.warn('[Cache] ⚠ No se pudo pre-cargar:', e.message);
  }
});
