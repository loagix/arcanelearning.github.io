const GEMINI_API_KEY = 'AQ.Ab8RN6LA20ZGCi3Q7CGS44rCZ6Bbp9BvxGZBSJm4kjr03WZmuQ';
const GEMINI_MODEL  = 'gemini-3.5-flash-lite';

async function getCoords(zip) {
  const isCanada = /^[A-Za-z]\d[A-Za-z]/.test(zip);
  const country = isCanada ? 'CA' : 'US';
  const res = await fetch(
    `https://nominatim.openstreetmap.org/search?postalcode=${encodeURIComponent(zip)}&country=${country}&format=json&limit=1`,
    { headers: { 'User-Agent': 'PolarCalc/1.0' } }
  );
  const data = await res.json();
  if (!data.length) throw new Error('ZIP code not found. Try again.');
  return { lat: parseFloat(data[0].lat), lon: parseFloat(data[0].lon), name: data[0].display_name };
}

async function getWeather(lat, lon) {
  const res = await fetch(
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,snowfall` +
    `&hourly=temperature_2m,snowfall,precipitation,weathercode,windgusts_10m,visibility` +
    `&daily=temperature_2m_max,temperature_2m_min,snowfall_sum,precipitation_sum,wind_speed_10m_max,weathercode` +
    `&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch&forecast_days=7&timezone=auto`
  );
  return res.json();
}

const FREEZING_CODES = [56, 57, 66, 67];
const WINTER_ALERT_EVENTS = [
  'Blizzard Warning', 'Ice Storm Warning', 'Winter Storm Warning',
  'Winter Storm Watch', 'Winter Weather Advisory', 'Freezing Rain Advisory',
  'Wind Chill Warning', 'Wind Chill Advisory', 'Lake Effect Snow Warning',
  'Lake Effect Snow Advisory', 'Heavy Snow Warning'
];

async function getNWSAlerts(lat, lon) {
  try {
    const res = await fetch(`https://api.weather.gov/alerts/active?point=${lat},${lon}`);
    if (!res.ok) return [];
    const data = await res.json();
    return (data.features || [])
      .map(f => f.properties.event)
      .filter(e => WINTER_ALERT_EVENTS.some(w => e.includes(w.split(' ')[0])));
  } catch {
    return [];
  }
}

function analyzeHourly(weather) {
  const times = weather.hourly.time;
  const now = new Date();

  const next24 = times.map((t, i) => {
    const dt = new Date(t);
    const h = (dt - now) / 3600000;
    return { i, dt, h };
  }).filter(x => x.h >= 0 && x.h <= 24);

  const overnight = next24.filter(x => { const hr = x.dt.getHours(); return hr >= 20 || hr <= 7; });
  const morning   = next24.filter(x => { const hr = x.dt.getHours(); return hr >= 5 && hr <= 9; });

  const sumSnow = arr => arr.reduce((s, x) => s + (weather.hourly.snowfall[x.i] || 0), 0);
  const hasCode = (arr, codes) => arr.some(x => codes.includes(weather.hourly.weathercode[x.i]));

  return {
    overnightSnow:  sumSnow(overnight).toFixed(2),
    morningSnow:    sumSnow(morning).toFixed(2),
    total24hSnow:   sumSnow(next24).toFixed(2),
    hasFreezingRain: hasCode(next24, FREEZING_CODES),
    minTemp:        Math.min(...next24.map(x => weather.hourly.temperature_2m[x.i])).toFixed(1),
    maxWindGusts:   Math.max(...next24.map(x => weather.hourly.windgusts_10m[x.i] || 0)).toFixed(1),
    minVisibilityFt: Math.round(Math.min(...next24.map(x => weather.hourly.visibility[x.i] || 99999)) * 3.281),
  };
}

async function getPrediction(weather, locationName, alerts, schoolType, snowDaysSoFar, afdResult) {
  const a = analyzeHourly(weather);
  const c = weather.current;
  const d = weather.daily;

  const alertStr = alerts.length
    ? `ACTIVE NWS ALERTS: ${alerts.join(', ')}`
    : 'No active NWS alerts';

  const afdStr = afdResult?.phrases?.length
    ? `NWS FORECAST DISCUSSION SIGNALS: ${afdResult.phrases.join(', ')}`
    : 'No notable phrases in NWS discussion';

  const schoolCtx = { public: 'Public school', rural: 'Rural school (lower threshold to cancel)', private: 'Private school (higher threshold)', college: 'College/university (rarely closes)' }[schoolType] || 'Public school';

  const prompt = `You are an expert snow day predictor. Give a snow day chance (0-100) and a 2-3 sentence explanation.

KEY SIGNALS:
- NWS alerts and forecast discussion are the strongest signals
- Overnight snow (10pm-7am) matters most — roads won't be plowed in time
- Freezing rain is often worse than snow
- Regional calibration: southern states cancel at 1-2in; northern states need 5+in
- School type: ${schoolCtx}
- Snow days used this year: ${snowDaysSoFar}

DATA:
${alertStr}
${afdStr}
Current: ${c.temperature_2m}°F (feels like ${c.apparent_temperature}°F), Wind ${c.wind_speed_10m} mph
Overnight snow: ${a.overnightSnow} in, Morning snow: ${a.morningSnow} in, Total 24h: ${a.total24hSnow} in
Freezing rain: ${a.hasFreezingRain ? 'YES' : 'No'}, Overnight low: ${a.minTemp}°F
Max wind gusts: ${a.maxWindGusts} mph, Min visibility: ${a.minVisibilityFt} ft
Tomorrow: High ${d.temperature_2m_max[1]}°F / Low ${d.temperature_2m_min[1]}°F, Snow ${d.snowfall_sum[1]} in
Location: ${locationName}

Respond ONLY in this exact JSON format with no markdown:
{"chance": 75, "explanation": "Your explanation here."}`;

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
      }
    );
    const data = await res.json();
    if (data.error) throw new Error(data.error.message);
    const text  = data.candidates[0].content.parts[0].text;
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('no JSON in response');
    return { ...JSON.parse(match[0]), source: 'ai' };
  } catch (err) {
    console.error('Gemini failed, using formula:', err);
    return { ...formulaPrediction(weather, alerts, schoolType, snowDaysSoFar, afdResult), source: 'formula' };
  }
}

function formulaPrediction(weather, alerts, schoolType, snowDaysSoFar, afdResult) {
  const a = analyzeHourly(weather);
  const overnight = parseFloat(a.overnightSnow);
  const morning   = parseFloat(a.morningSnow);
  const minTemp   = parseFloat(a.minTemp);
  const gusts     = parseFloat(a.maxWindGusts);
  const vis       = a.minVisibilityFt;

  let score = 0;
  const reasons = [];

  // NWS alerts — strongest signal
  if (alerts.some(a => /Blizzard/i.test(a)))              { score += 42; reasons.push('a blizzard warning is in effect'); }
  else if (alerts.some(a => /Ice Storm/i.test(a)))        { score += 40; reasons.push('an ice storm warning is active'); }
  else if (alerts.some(a => /Winter Storm Warning/i.test(a))) { score += 34; reasons.push('a winter storm warning is active'); }
  else if (alerts.some(a => /Winter Storm Watch/i.test(a)))   { score += 20; reasons.push('a winter storm watch is in effect'); }
  else if (alerts.some(a => /Advisory/i.test(a)))         { score += 10; reasons.push('a winter weather advisory is posted'); }

  // NWS Forecast Discussion
  if (afdResult?.score) {
    score += afdResult.score;
    if (afdResult.phrases.length) reasons.push(afdResult.phrases[0]);
  }

  // Overnight snowfall
  if      (overnight >= 8) { score += 30; reasons.push(`${overnight}" of overnight snow`); }
  else if (overnight >= 5) { score += 24; reasons.push(`${overnight}" of overnight snow`); }
  else if (overnight >= 3) { score += 17; reasons.push(`${overnight}" of overnight snow`); }
  else if (overnight >= 1) { score += 9;  reasons.push(`${overnight}" overnight accumulation`); }
  else if (overnight >= 0.5) score += 4;

  // Morning snowfall
  if      (morning >= 3)   { score += 15; reasons.push(`${morning}" falling during the morning commute`); }
  else if (morning >= 1.5) { score += 10; reasons.push(`${morning}" expected during morning hours`); }
  else if (morning >= 0.5)   score += 5;

  // Freezing rain / ice
  if (a.hasFreezingRain) { score += 16; reasons.push('freezing rain or ice expected'); }

  // Temperature
  if      (minTemp < 0)  { score += 10; reasons.push(`dangerous cold (${minTemp}°F overnight)`); }
  else if (minTemp < 10) { score += 7;  reasons.push(`very cold overnight low (${minTemp}°F)`); }
  else if (minTemp < 20)   score += 4;

  // Wind gusts
  if      (gusts > 50) { score += 8; reasons.push(`dangerous gusts up to ${gusts} mph`); }
  else if (gusts > 35) { score += 5; reasons.push(`strong gusts up to ${gusts} mph`); }

  // Visibility
  if      (vis < 500)  { score += 7; reasons.push('near-zero visibility'); }
  else if (vis < 1000)   score += 3;

  // School type multiplier
  const mult = { rural: 1.18, public: 1.0, private: 0.82, college: 0.55 };
  score *= (mult[schoolType] || 1.0);

  // Snow days used — districts resist adding more after several
  if      (snowDaysSoFar >= 5) score *= 0.82;
  else if (snowDaysSoFar >= 3) score *= 0.91;

  const chance = Math.round(Math.min(score, 100));

  // Build explanation
  let explanation;
  if (reasons.length === 0) {
    explanation = chance < 10
      ? 'Conditions look clear — very unlikely to see a snow day.'
      : 'Minimal winter weather is expected in your area.';
  } else {
    const top = reasons.slice(0, 2);
    const joined = top.length === 1 ? top[0] : `${top[0]} and ${top[1]}`;
    if      (chance >= 75) explanation = `Strong chance of cancellation — ${joined}. Administrators are very likely to close.`;
    else if (chance >= 50) explanation = `Decent chance of a snow day due to ${joined}. Watch for official announcements tonight.`;
    else if (chance >= 25) explanation = `Some winter weather ahead with ${joined}, but may fall short of triggering a cancellation.`;
    else                   explanation = `Light conditions expected — ${joined} present but unlikely to close schools.`;
  }

  return { chance, explanation };
}

function setProgress(pct, label) {
  const bar = document.querySelector('.progress-bar');
  const lbl = document.querySelector('.progress-label');
  if (bar) bar.style.width = pct + '%';
  if (lbl) lbl.textContent = label;
}

const AI_STEPS = [
  'Analyzing snowfall patterns...',
  'Checking regional thresholds...',
  'Evaluating overnight accumulation...',
  'Reviewing bus route conditions...',
  'Weighing NWS alert severity...',
  'Computing wind chill impact...',
  'Cross-referencing temperature data...',
  'Finalizing snow day prediction...',
];

let _aiInterval = null;
function startAITicker(startPct) {
  let pct = startPct;
  let idx = 0;
  setProgress(pct, AI_STEPS[0]);
  _aiInterval = setInterval(() => {
    idx = (idx + 1) % AI_STEPS.length;
    pct = Math.min(pct + 4, 94);
    setProgress(pct, AI_STEPS[idx]);
  }, 550);
}
function stopAITicker() {
  clearInterval(_aiInterval);
  _aiInterval = null;
}

function countUp(el, target, duration = 800) {
  const start = performance.now();
  function tick(now) {
    const p = Math.min((now - start) / duration, 1);
    const ease = 1 - Math.pow(1 - p, 3);
    el.textContent = Math.round(ease * target) + '%';
    if (p < 1) requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}

function circleGauge(pct) {
  const r = 82, cx = 100, cy = 100, size = 200;
  const circ = 2 * Math.PI * r;
  const trackLen = circ * 0.78;
  const gapLen   = circ * 0.22;
  const fillLen  = (pct / 100) * trackLen;
  const rot = 128;
  return { svg: `
    <svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" class="gauge-svg">
      <defs>
        <linearGradient id="gg" x1="0" y1="1" x2="1" y2="0">
          <stop offset="0%" stop-color="#a8d8f0"/>
          <stop offset="100%" stop-color="#1d6fa8"/>
        </linearGradient>
      </defs>
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#e5e5ea" stroke-width="9"
        stroke-dasharray="${trackLen} ${gapLen}" stroke-linecap="round"
        transform="rotate(${rot} ${cx} ${cy})"/>
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="url(#gg)" stroke-width="9"
        stroke-dasharray="0 ${circ}" stroke-linecap="round"
        transform="rotate(${rot} ${cx} ${cy})" class="gauge-fill"
        data-fill="${fillLen}" data-circ="${circ}"/>
      <text x="${cx}" y="${cy + 13}" text-anchor="middle" class="gauge-pct" id="chance-num">0%</text>
    </svg>`, fillLen, circ };
}

function busRisk(analyzed, alerts) {
  if (alerts.some(a => a.includes('Blizzard') || a.includes('Ice Storm'))) return { label: 'Extreme', cls: 'extreme' };
  const snow = parseFloat(analyzed.total24hSnow);
  const gusts = parseFloat(analyzed.maxWindGusts);
  const temp = parseFloat(analyzed.minTemp);
  if (snow >= 6 || analyzed.hasFreezingRain || gusts > 50) return { label: 'Extreme', cls: 'extreme' };
  if (snow >= 4 || temp < 10 || gusts > 35) return { label: 'High', cls: 'high' };
  if (snow >= 2 || temp < 20 || gusts > 25) return { label: 'Medium', cls: 'medium' };
  return { label: 'Low', cls: 'low' };
}

async function getNWSData(lat, lon) {
  try {
    const pointRes = await fetch(`https://api.weather.gov/points/${lat.toFixed(4)},${lon.toFixed(4)}`);
    if (!pointRes.ok) return { periods: null, cwa: null };
    const { properties: { forecastHourly, cwa } } = await pointRes.json();
    const fcRes = await fetch(forecastHourly);
    if (!fcRes.ok) return { periods: null, cwa };
    const { properties: { periods } } = await fcRes.json();
    return { periods, cwa };
  } catch {
    return { periods: null, cwa: null };
  }
}

async function getNWSAFD(cwa) {
  if (!cwa) return null;
  try {
    const listRes = await fetch(`https://api.weather.gov/products/types/AFD/locations/${cwa}`);
    if (!listRes.ok) return null;
    const listData = await listRes.json();
    const latest = listData['@graph']?.[0]?.['@id'];
    if (!latest) return null;
    const afdRes = await fetch(latest);
    if (!afdRes.ok) return null;
    const afd = await afdRes.json();
    return afd.properties?.productText || null;
  } catch {
    return null;
  }
}

async function getNearbyTowns(lat, lon) {
  try {
    const query = `[out:json];node[place~"^(city|town)$"](around:60000,${lat},${lon});out 6;`;
    const res = await fetch('https://overpass-api.de/api/interpreter', {
      method: 'POST',
      body: 'data=' + encodeURIComponent(query)
    });
    const data = await res.json();
    return (data.elements || [])
      .filter(e => {
        if (!e.tags?.name) return false;
        const dlat = e.lat - lat, dlon = e.lon - lon;
        return Math.sqrt(dlat * dlat + dlon * dlon) * 111 > 8;
      })
      .slice(0, 3)
      .map(e => ({ name: e.tags.name, lat: e.lat, lon: e.lon }));
  } catch {
    return [];
  }
}

const AFD_SIGNALS = [
  { re: /school.*clos|clos.*school/i,                      pts: 20, phrase: 'school closures mentioned by NWS meteorologist' },
  { re: /life.?threatening|extreme.?danger/i,              pts: 18, phrase: 'life-threatening conditions in NWS forecast' },
  { re: /impassable|travel.*impossible|impossible.*travel/i,pts: 16, phrase: 'impassable roads expected per NWS' },
  { re: /blizzard/i,                                       pts: 15, phrase: 'blizzard conditions in NWS discussion' },
  { re: /whiteout|white.?out/i,                            pts: 13, phrase: 'whiteout conditions mentioned' },
  { re: /dangerous.*travel|travel.*dangerous|treacherous/i, pts: 12, phrase: 'dangerous travel expected per NWS' },
  { re: /significant.*snow|heavy.*snow|major.*snow/i,      pts: 10, phrase: 'significant snowfall in NWS discussion' },
  { re: /difficult.*travel|travel.*difficult/i,            pts: 7,  phrase: 'difficult travel conditions forecast' },
  { re: /freezing.*rain|ice.*accum|sleet/i,                pts: 7,  phrase: 'freezing rain or ice in NWS forecast' },
];

function parseAFD(text) {
  if (!text) return { score: 0, phrases: [] };
  const hits = AFD_SIGNALS.filter(s => s.re.test(text));
  return {
    score:   Math.min(hits.reduce((sum, s) => sum + s.pts, 0), 28),
    phrases: hits.map(s => s.phrase),
  };
}

function hourLabel(h) {
  if (h === 0)  return '12a';
  if (h === 12) return '12p';
  return h > 12 ? (h - 12) + 'p' : h + 'a';
}

let _chartCoords = [];
const CHART_W = 580, CHART_H = 140, CHART_PL = 32, CHART_PR = 10, CHART_PT = 14, CHART_PB = 30;

function buildLineChart(points, title, source, bands = [], markers = []) {
  if (!points.length) return '';

  const W = CHART_W, H = CHART_H, pL = CHART_PL, pR = CHART_PR, pT = CHART_PT, pB = CHART_PB;
  const cW = W - pL - pR, cH = H - pT - pB;
  const maxV = Math.max(...points.map(p => p.v), 0.01);

  const coords = points.map((p, i) => ({
    x: pL + (i / (points.length - 1)) * cW,
    y: pT + cH - (p.v / maxV) * cH,
    label: p.label,
    timeStr: p.timeStr,
    valStr: p.valStr,
    v: p.v
  }));

  _chartCoords = coords;

  const linePath = coords.map((c, i) => {
    if (i === 0) return `M${c.x},${c.y}`;
    const prev = coords[i - 1];
    const cpx = (c.x - prev.x) / 2.8;
    return `C${prev.x + cpx},${prev.y} ${c.x - cpx},${c.y} ${c.x},${c.y}`;
  }).join(' ');

  const fillPath = linePath + ` L${coords[coords.length-1].x},${pT+cH} L${coords[0].x},${pT+cH}Z`;

  const bandRects = bands.map(b => {
    const x1 = (pL + b.sf * cW).toFixed(1);
    const x2 = (pL + b.ef * cW).toFixed(1);
    return `<rect x="${x1}" y="${pT}" width="${Math.max(0, x2 - x1)}" height="${cH}" fill="${b.color}" opacity="${b.opacity}"/>`;
  }).join('');

  const gridLines = [0.25, 0.5, 0.75, 1].map(f => {
    const y = pT + cH - f * cH;
    return `<line x1="${pL}" y1="${y}" x2="${W-pR}" y2="${y}" class="chart-grid"/>`;
  }).join('');

  const timeLabels = coords.filter(c => c.label).map(c =>
    `<text x="${c.x}" y="${H - 4}" text-anchor="middle" class="chart-time">${c.label}</text>`
  ).join('');

  const yTop = maxV.toFixed(maxV < 1 ? 2 : 0);
  const yMid = (maxV / 2).toFixed(maxV < 1 ? 2 : 0);

  return `
    <div class="chart-section">
      <div class="chart-header">
        <div class="chart-title">${title}</div>
        <div class="chart-source">${source}</div>
      </div>
      <div class="chart-wrap">
        <svg viewBox="0 0 ${W} ${H}" class="line-chart" id="precip-chart">
          <defs>
            <linearGradient id="fill-grad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#3b9fd4" stop-opacity="0.2"/>
              <stop offset="100%" stop-color="#3b9fd4" stop-opacity="0"/>
            </linearGradient>
          </defs>
          ${bandRects}
          ${gridLines}
          <line x1="${pL}" y1="${pT}" x2="${pL}" y2="${pT+cH}" class="chart-axis"/>
          <line x1="${pL}" y1="${pT+cH}" x2="${W-pR}" y2="${pT+cH}" class="chart-axis"/>
          <path d="${fillPath}" fill="url(#fill-grad)"/>
          <path d="${linePath}" class="chart-line chart-line-path" pathLength="1"/>
          <text x="${pL-4}" y="${pT+5}" text-anchor="end" class="chart-y-label">${yTop}</text>
          <text x="${pL-4}" y="${pT+cH/2+4}" text-anchor="end" class="chart-y-label">${yMid}</text>
          ${timeLabels}
          ${markers.map(m => {
            const x = (pL + m.frac * cW).toFixed(1);
            return `<line x1="${x}" y1="${pT}" x2="${x}" y2="${pT+cH}" stroke="#6e6e73" stroke-width="1.5" stroke-dasharray="4 3"/>
                    <text x="${parseFloat(x)+4}" y="${pT+10}" font-size="8" fill="#6e6e73" font-family="-apple-system,sans-serif">${m.label}</text>`;
          }).join('')}
          <line id="chart-crosshair" x1="0" y1="${pT}" x2="0" y2="${pT+cH}" class="chart-crosshair" style="display:none"/>
          <circle id="chart-dot" r="4" class="chart-hover-dot" style="display:none"/>
          <rect x="${pL}" y="${pT}" width="${cW}" height="${cH}" fill="transparent" id="chart-overlay"/>
        </svg>
        <div id="chart-tooltip" class="chart-tooltip" style="display:none">
          <div class="tooltip-time" id="tt-time"></div>
          <div class="tooltip-val" id="tt-val"></div>
        </div>
      </div>
      <div class="chart-legend">
        <span><span class="legend-dot precip"></span>Precip</span>
        ${bands.some(b => b.label === '🚌') ? '<span><span class="legend-dot" style="background:#ff9500;opacity:0.7"></span>Bus active</span>' : ''}
        ${bands.some(b => b.label === '🏫') ? '<span><span class="legend-dot" style="background:#3b9fd4;opacity:0.5"></span>School hrs</span>' : ''}
        ${markers.length ? '<span style="display:inline-flex;align-items:center;gap:4px"><svg width="12" height="10"><line x1="6" y1="0" x2="6" y2="10" stroke="#6e6e73" stroke-width="1.5" stroke-dasharray="3 2"/></svg>Call time</span>' : ''}
      </div>
    </div>`;
}

function setupChartHover() {
  const overlay = document.getElementById('chart-overlay');
  const svg     = document.getElementById('precip-chart');
  const tooltip = document.getElementById('chart-tooltip');
  const xhair   = document.getElementById('chart-crosshair');
  const dot     = document.getElementById('chart-dot');
  if (!overlay || !svg || !_chartCoords.length) return;

  function onMove(e) {
    const rect = svg.getBoundingClientRect();
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const mouseX = ((clientX - rect.left) / rect.width) * CHART_W;

    let nearest = _chartCoords[0];
    for (const c of _chartCoords) {
      if (Math.abs(c.x - mouseX) < Math.abs(nearest.x - mouseX)) nearest = c;
    }

    xhair.setAttribute('x1', nearest.x); xhair.setAttribute('x2', nearest.x);
    xhair.style.display = '';
    dot.setAttribute('cx', nearest.x); dot.setAttribute('cy', nearest.y);
    dot.style.display = '';

    const pct = ((nearest.x - CHART_PL) / (CHART_W - CHART_PL - CHART_PR)) * 100;
    tooltip.style.left = `calc(${pct}% + ${CHART_PL * (rect.width / CHART_W)}px)`;
    tooltip.style.display = 'block';
    if (pct > 70) tooltip.style.transform = 'translateX(-85%)';
    else if (pct < 15) tooltip.style.transform = 'translateX(-15%)';
    else tooltip.style.transform = 'translateX(-50%)';

    document.getElementById('tt-time').textContent = nearest.timeStr;
    document.getElementById('tt-val').textContent  = nearest.valStr;
  }

  function onLeave() {
    xhair.style.display = 'none';
    dot.style.display   = 'none';
    tooltip.style.display = 'none';
  }

  overlay.addEventListener('mousemove',  onMove);
  overlay.addEventListener('mouseleave', onLeave);
  overlay.addEventListener('touchmove',  onMove, { passive: true });
  overlay.addEventListener('touchend',   onLeave);
}

const WI = {
  sun:   '☀️',
  cloud: '☁️',
  snow:  '❄️',
  rain:  '🌧️',
  ice:   '🌨️',
};

function weatherIcon(code) {
  if (code >= 71 && code <= 77) return WI.snow;
  if (code >= 85 && code <= 86) return WI.snow;
  if (code >= 56 && code <= 67) return WI.ice;
  if (code >= 51 && code <= 55) return WI.rain;
  if (code >= 61 && code <= 65) return WI.rain;
  if (code >= 1  && code <= 3)  return WI.cloud;
  if (code === 0) return WI.sun;
  return WI.cloud;
}

function dayChanceScore(snow, minTemp, gusts, wCode) {
  let s = 0;
  s += Math.min((snow / 7) * 55, 55);
  if (minTemp < 32) s += Math.min(((32 - minTemp) / 32) * 20, 20);
  if (gusts > 20)   s += Math.min(((gusts - 20) / 40) * 10, 10);
  if ([56,57,66,67].includes(wCode)) s += 15;
  return Math.round(Math.min(s, 100));
}

function chanceClass(pct) {
  if (pct >= 70) return 'extreme';
  if (pct >= 45) return 'high';
  if (pct >= 20) return 'medium';
  return 'low';
}

function buildNearbyComparison(towns, mainChance) {
  if (!towns.length) return '';
  const cards = towns.map(t => {
    const cls = chanceClass(t.chance);
    const diff = t.chance - mainChance;
    const deltaClass = diff > 2 ? 'up' : diff < -2 ? 'down' : '';
    const deltaStr = diff > 2 ? `+${diff}% vs yours` : diff < -2 ? `${diff}% vs yours` : 'similar to yours';
    return `
      <div class="nearby-card">
        <div class="nearby-bar ${cls}"></div>
        <div class="nearby-name">${t.name}</div>
        <div class="nearby-chance ${cls}">${t.chance}%</div>
        <div class="nearby-delta ${deltaClass}">${deltaStr}</div>
      </div>`;
  }).join('');
  return `
    <div class="nearby-section">
      <div class="week-title">Nearby Comparison</div>
      <div class="nearby-row">${cards}</div>
      <div class="week-note">Formula-based · towns within ~40 miles</div>
    </div>`;
}

function buildWeekGlance(weather, aiChance) {
  const d = weather.daily;
  const cards = Array.from({ length: 5 }, (_, i) => {
    const dt      = new Date(d.time[i] + 'T12:00:00');
    const dayName = i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : dt.toLocaleDateString('en-US', { weekday: 'short' });
    const dateStr = dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const snow    = (d.snowfall_sum[i] || 0).toFixed(1);
    const chance  = i === 0 ? aiChance : dayChanceScore(d.snowfall_sum[i] || 0, d.temperature_2m_min[i], d.wind_speed_10m_max[i] || 0, d.weathercode[i] || 0);
    const icon    = weatherIcon(d.weathercode[i] || 0);
    const cls     = chanceClass(chance);
    const todayMark = i === 0 ? ' glance-today' : '';
    return `
      <div class="glance-card${todayMark}">
        <div class="glance-day">${dayName}</div>
        <div class="glance-date">${dateStr}</div>
        <div class="glance-icon">${icon}</div>
        <div class="glance-snow">${snow}"</div>
        <div class="glance-chance ${cls}">${chance}%</div>
      </div>`;
  }).join('');

  return `
    <div class="week-glance">
      <div class="week-title">Week at a Glance</div>
      <div class="glance-row">${cards}</div>
      <div class="week-note">Today uses AI prediction · Other days formula-based</div>
    </div>`;
}

const CALL_TIMES = { public: 5.5, rural: 5.0, private: 6.5, college: 7.0 };

function computeChartOverlays(pts, schoolType) {
  if (pts.length < 2) return { bands: [], markers: [] };
  const t0 = pts[0].absTime.getTime();
  const tN = pts[pts.length - 1].absTime.getTime();
  const dur = tN - t0;
  if (dur <= 0) return { bands: [], markers: [] };

  const frac = ms => (ms - t0) / dur;
  const toMs = (day, h) => {
    const d = new Date();
    d.setDate(d.getDate() + day);
    d.setHours(Math.floor(h), Math.round((h % 1) * 60), 0, 0);
    return d.getTime();
  };
  const hLabel = h => {
    const hr = Math.floor(h), min = Math.round((h % 1) * 60);
    const ampm = hr < 12 ? 'a' : 'p';
    const disp = hr === 0 ? 12 : hr > 12 ? hr - 12 : hr;
    return min ? `${disp}:${String(min).padStart(2,'0')}${ampm}` : `${disp}${ampm}`;
  };

  const schoolHours = { public: [7.5, 15], rural: [7, 15.5], private: [8, 16], college: null }[schoolType];
  const busPairs = schoolType === 'college' ? [] : [[6, 9], [14, 17]];
  const callH = CALL_TIMES[schoolType] ?? 5.5;
  const bands = [], markers = [];

  for (const day of [0, 1]) {
    for (const [bs, be] of busPairs) {
      const sf = frac(toMs(day, bs)), ef = frac(toMs(day, be));
      if (ef > 0 && sf < 1) bands.push({ sf: Math.max(0, sf), ef: Math.min(1, ef), color: '#ff9500', opacity: 0.13, label: '🚌' });
    }
    if (schoolHours) {
      const sf = frac(toMs(day, schoolHours[0])), ef = frac(toMs(day, schoolHours[1]));
      if (ef > 0 && sf < 1) bands.push({ sf: Math.max(0, sf), ef: Math.min(1, ef), color: '#3b9fd4', opacity: 0.08, label: '🏫' });
    }
    const cf = frac(toMs(day, callH));
    if (cf > 0.01 && cf < 0.99) markers.push({ frac: cf, label: `Call ~${hLabel(callH)}` });
  }

  return { bands, markers };
}

function buildCharts(weather, nwsPeriods, schoolType) {
  const now = new Date();

  if (nwsPeriods) {
    const pts = nwsPeriods.slice(0, 26).map(p => {
      const dt = new Date(p.startTime);
      const h = (dt - now) / 3600000;
      if (h < -0.5 || h > 24) return null;
      const hr = dt.getHours();
      const v  = p.probabilityOfPrecipitation?.value ?? 0;
      const timeStr = dt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
      return { v, label: hr % 3 === 0 ? hourLabel(hr) : null, timeStr, valStr: `${v}% precip chance`, absTime: dt };
    }).filter(Boolean);
    const { bands: b1, markers: m1 } = computeChartOverlays(pts, schoolType);
    return buildLineChart(pts, 'Precipitation Chance — next 24h', 'NWS', b1, m1);
  }

  const pts = weather.hourly.time.map((t, i) => {
    const dt = new Date(t);
    const h  = (dt - now) / 3600000;
    if (h < -0.5 || h > 24) return null;
    const hr   = dt.getHours();
    const snow = weather.hourly.snowfall[i] || 0;
    const timeStr = dt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    return { v: snow, label: hr % 3 === 0 ? hourLabel(hr) : null, timeStr, valStr: `${snow.toFixed(2)}" snowfall`, absTime: dt };
  }).filter(Boolean);

  const { bands: b2, markers: m2 } = computeChartOverlays(pts, schoolType);
  return buildLineChart(pts, 'Snowfall — next 24h (in)', 'Open-Meteo', b2, m2);
}

document.getElementById('calc-btn').addEventListener('click', async () => {
  const zip        = document.getElementById('zip').value.trim();
  const schoolType = document.getElementById('school-type').value;
  const snowDays   = parseInt(document.getElementById('snow-days').value) || 0;
  const result     = document.getElementById('result');

  if (!zip) return;

  result.className = 'result loading';
  result.innerHTML = `
    <span class="progress-label">Finding location...</span>
    <div class="progress-bar-wrap"><div class="progress-bar"></div></div>
  `;

  try {
    setProgress(8, 'Finding location...');
    const coords = await getCoords(zip);
    const nearbyTownsPromise = getNearbyTowns(coords.lat, coords.lon);
    setProgress(22, 'Location found — fetching weather data...');
    await new Promise(r => setTimeout(r, 180));
    setProgress(32, 'Pulling NWS alerts...');

    const [weather, alerts, nwsData] = await Promise.all([
      getWeather(coords.lat, coords.lon),
      getNWSAlerts(coords.lat, coords.lon),
      getNWSData(coords.lat, coords.lon)
    ]);

    setProgress(72, 'Reading NWS forecast discussion...');
    const afdText   = await getNWSAFD(nwsData.cwa);
    const afdResult = parseAFD(afdText);

    setProgress(90, 'Calculating prediction...');
    const prediction = await getPrediction(weather, coords.name, alerts, schoolType, snowDays, afdResult);
    const nwsPeriods = nwsData.periods;

    const nearbyTowns = await nearbyTownsPromise;
    const nearbyResults = (await Promise.all(
      nearbyTowns.map(async t => {
        try {
          const w = await getWeather(t.lat, t.lon);
          const p = formulaPrediction(w, [], schoolType, snowDays, { score: 0, phrases: [] });
          return { name: t.name, chance: p.chance };
        } catch { return null; }
      })
    )).filter(Boolean);

    setProgress(100, 'Done');

    const a = analyzeHourly(weather);
    const risk = busRisk(a, alerts);
    const shortName = coords.name.split(',').slice(0, 2).join(',');
    const alertBadges = alerts.map(a => `<span class="alert-badge">${a}</span>`).join('');
    const gauge = circleGauge(prediction.chance);

    document.querySelector('.form').classList.add('hidden');

    result.className = 'result animate-in';
    result.innerHTML = `
      <button class="back-btn" id="back-btn">← Back</button>
      <div class="result-main">
        <div class="gauge-side">${gauge.svg}</div>
        <div class="info-side">
          ${alertBadges ? `<div class="alert-badges">${alertBadges}</div>` : ''}
          <p class="explanation">${prediction.explanation}</p>
        </div>
      </div>

      <div class="stats-row">
        <div class="stat-card" style="animation-delay:0.15s">
          <div class="stat-value">${a.minTemp}°F</div>
          <div class="stat-label">Overnight Low</div>
        </div>
        <div class="stat-card" style="animation-delay:0.2s">
          <div class="stat-value">${a.total24hSnow}"</div>
          <div class="stat-label">Total Snowfall</div>
        </div>
        <div class="stat-card" style="animation-delay:0.25s">
          <div class="stat-value">${a.maxWindGusts} mph</div>
          <div class="stat-label">Max Wind Gusts</div>
        </div>
        <div class="stat-card risk-${risk.cls}" style="animation-delay:0.3s">
          <div class="stat-value">${risk.label}</div>
          <div class="stat-label">Bus Route Risk</div>
        </div>
      </div>

      ${buildWeekGlance(weather, prediction.chance)}

      ${buildNearbyComparison(nearbyResults, prediction.chance)}

      ${buildCharts(weather, nwsPeriods, schoolType)}

      ${afdResult?.phrases?.length ? `<div class="afd-note">NWS Discussion: ${afdResult.phrases.slice(0,2).join(' · ')}</div>` : ''}
<div class="location">${shortName}</div>
    `;

    countUp(document.getElementById('chance-num'), prediction.chance);
    setTimeout(() => {
      const fill = document.querySelector('.gauge-fill');
      if (fill) fill.style.strokeDasharray = `${gauge.fillLen} ${gauge.circ}`;
    }, 80);

    setupChartHover();

    document.getElementById('back-btn').addEventListener('click', () => {
      document.querySelector('.form').classList.remove('hidden');
      result.className = 'result hidden';
    });

  } catch (e) {
    result.className = 'result error';
    result.textContent = e.message || 'Something went wrong. Try again.';
  }
});

document.getElementById('zip').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') document.getElementById('calc-btn').click();
});

document.querySelectorAll('.seg-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.seg-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById('school-type').value = btn.dataset.val;
  });
});

(function snow() {
  const canvas = document.getElementById('snow-canvas');
  const ctx = canvas.getContext('2d');
  let flakes = [];

  function resize() {
    canvas.width  = window.innerWidth;
    canvas.height = window.innerHeight;
  }

  function makeFlake(randomY) {
    return {
      x:       Math.random() * canvas.width,
      y:       randomY ? Math.random() * canvas.height : -10,
      r:       Math.random() * 2.5 + 0.8,
      speed:   Math.random() * 1.2 + 0.4,
      drift:   Math.random() * 0.4 - 0.2,
      opacity: Math.random() * 0.35 + 0.15,
    };
  }

  resize();
  for (let i = 0; i < 90; i++) flakes.push(makeFlake(true));
  window.addEventListener('resize', resize);

  function loop() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const f of flakes) {
      ctx.beginPath();
      ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(100, 180, 220, ${f.opacity})`;
      ctx.fill();
      f.y += f.speed;
      f.x += f.drift;
      if (f.y > canvas.height + 10) {
        f.y = -10;
        f.x = Math.random() * canvas.width;
      }
    }
    requestAnimationFrame(loop);
  }
  loop();
})();
