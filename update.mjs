// 국토교통부 아파트 매매 실거래가(상세) API에서 거래를 받아 data.json을 만듭니다.
// 실행: SERVICE_KEY=발급받은키 node scripts/update.mjs
import fs from 'node:fs/promises';

const KEY = process.env.SERVICE_KEY;
const API = process.env.API_URL ||
  'https://apis.data.go.kr/1613000/RTMSDataSvcAptTradeDev/getRTMSDataSvcAptTradeDev';
const YEARS_BACK = 3;   // 신고가 비교 기간(년)
const SHOW_DAYS = 90;   // 화면에 보여줄 기간(일)

if (!KEY) { console.log('::warning::SERVICE_KEY가 아직 없어서 자료 갱신은 건너뜁니다. Settings → Secrets and variables → Actions에 SERVICE_KEY를 넣어주세요.'); process.exit(0); }

const cfg = JSON.parse(await fs.readFile('config.json', 'utf8'));
const dongNames = new Set((cfg.dongs || []).filter(d => !d.code).map(d => d.name));
const wholeCodes = new Set((cfg.dongs || []).filter(d => d.code).map(d => String(d.code)));  // 구 전체를 보여줄 때

// 한국 시간 기준 오늘
const now = new Date(Date.now() + 9 * 3600 * 1000);
const todayStr = now.toISOString().slice(0, 10);

function monthList(n) {
  const out = [];
  let y = now.getUTCFullYear(), m = now.getUTCMonth() + 1;
  for (let i = 0; i < n; i++) {
    out.push(`${y}${String(m).padStart(2, '0')}`);
    m--; if (m === 0) { m = 12; y--; }
  }
  return out;
}

// XML에서 태그 값 꺼내기 (영문 태그와 예전 한글 태그 모두 지원)
function tag(xml, names) {
  for (const n of names) {
    const m = xml.match(new RegExp(`<${n}>([\\s\\S]*?)</${n}>`));
    if (m) return m[1].trim();
  }
  return '';
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchMonth(code, ym) {
  const items = [];
  for (let page = 1; page < 50; page++) {
    const qs = new URLSearchParams({ serviceKey: KEY, LAWD_CD: code, DEAL_YMD: ym, pageNo: String(page), numOfRows: '1000' });
    let text = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(`${API}?${qs}`);
        text = await res.text();
        if (res.ok) break;
        throw new Error(`HTTP ${res.status}`);
      } catch (e) {
        if (attempt === 3) throw new Error(`${code} ${ym} 호출 실패: ${e.message}`);
        await sleep(2000 * attempt);
      }
    }
    const resultCode = tag(text, ['resultCode']);
    if (resultCode && !['00', '000'].includes(resultCode)) {
      throw new Error(`${code} ${ym} API 오류 ${resultCode}: ${tag(text, ['resultMsg'])}`);
    }
    if (!text.includes('<item>') && !resultCode) {
      throw new Error(`${code} ${ym} 응답을 읽을 수 없습니다: ${text.slice(0, 200)}`);
    }
    const chunks = text.match(/<item>[\s\S]*?<\/item>/g) || [];
    items.push(...chunks);
    const total = Number(tag(text, ['totalCount']) || 0);
    if (page * 1000 >= total || chunks.length === 0) break;
    await sleep(300);
  }
  return items;
}

function toDeal(x) {
  const y = tag(x, ['dealYear', '년']);
  const mo = tag(x, ['dealMonth', '월']);
  const d = tag(x, ['dealDay', '일']);
  const price = Number(tag(x, ['dealAmount', '거래금액']).replace(/[^0-9]/g, ''));
  const area = Number(tag(x, ['excluUseAr', '전용면적']));
  const cancel = /^o$/i.test(tag(x, ['cdealType', '해제여부']));
  return {
    apt: tag(x, ['aptNm', '아파트']),
    dong: tag(x, ['umdNm', '법정동']).trim(),
    id: tag(x, ['aptSeq']),
    area,
    floor: tag(x, ['floor', '층']),
    built: Number(tag(x, ['buildYear', '건축년도'])) || null,
    price,
    date: `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
    type: tag(x, ['dealingGbn', '거래유형']),
    cancel,
    cancelDate: tag(x, ['cdealDay', '해제사유발생일'])
  };
}

// 1) 받아오기
const months = monthList(YEARS_BACK * 12 + 1);
let deals = [];
for (const r of cfg.regions) {
  for (const ym of months) {
    const items = await fetchMonth(r.code, ym);
    deals.push(...items.map(x => ({ ...toDeal(x), sgg: r.code })));
    console.log(`${r.name} ${ym}: ${items.length}건`);
    await sleep(200);
  }
}
const noFilter = dongNames.size === 0 && wholeCodes.size === 0;
deals = deals.filter(d => d.price > 0 && d.apt && (noFilter || dongNames.has(d.dong) || wholeCodes.has(d.sgg)));
if (deals.length === 0) {
  console.error('받은 거래가 0건입니다. 지역 코드와 동 이름을 확인하세요. 기존 data.json은 그대로 둡니다.');
  process.exit(1);
}

// 2) 단지+전용면적별로 묶기
const keyOf = d => `${d.id || d.dong + '|' + d.apt}|${Math.round(d.area)}`;
const groups = new Map();
for (const d of deals) {
  const k = keyOf(d);
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(d);
}

// 3) 최근 거래마다 전고점·신고가·1년 거래 수 계산
const dayMs = 86400000;
const cutoff = new Date(Date.parse(todayStr) - SHOW_DAYS * dayMs).toISOString().slice(0, 10);
const out = [];
for (const d of deals) {
  if (d.date < cutoff) continue;
  const same = groups.get(keyOf(d));
  const from3y = new Date(Date.parse(d.date) - YEARS_BACK * 365 * dayMs).toISOString().slice(0, 10);
  const from1y = new Date(Date.parse(d.date) - 365 * dayMs).toISOString().slice(0, 10);
  let prevMax = 0;
  for (const o of same) {
    if (o === d || o.cancel) continue;
    if (o.date < d.date && o.date >= from3y && o.price > prevMax) prevMax = o.price;
  }
  const yearCount = same.filter(o => !o.cancel && o.date > from1y && o.date <= d.date).length;
  out.push({
    ...d,
    prevMax: prevMax || null,
    isNew: !d.cancel && prevMax > 0 && d.price > prevMax,
    yearCount
  });
}
out.sort((a, b) => b.date.localeCompare(a.date) || b.price - a.price);

const data = {
  updated: new Date().toISOString(),
  latest: (out.find(d => !d.cancel) || out[0])?.date || null,
  showDays: SHOW_DAYS,
  yearsBack: YEARS_BACK,
  deals: out
};
await fs.writeFile('data.json', JSON.stringify(data));
console.log(`완료: 최근 ${SHOW_DAYS}일 ${out.length}건, 신고가 ${out.filter(d => d.isNew).length}건`);
