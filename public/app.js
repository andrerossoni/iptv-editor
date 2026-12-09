/* IPTV Editor — editor da lista, roda inteiro no navegador.
 *
 * O catalogo do provedor fica no IndexedDB. As suas edicoes ficam num "overlay"
 * pequeno (so o que voce mudou), salvo no KV. Publicar significa gerar aqui os
 * arquivos que o player vai ler e enviar prontos para o Worker.
 */

const KINDS = ['live', 'vod', 'series'];
const LABEL = { live: 'Ao Vivo', vod: 'Filmes', series: 'Séries' };
const ROW_H = 34;
const UNCAT = '999999';          // pasta "Sem pasta"
const NEW_CAT_BASE = 900000;     // ids das pastas que voce cria
const CHUNK_BYTES = 4 * 1024 * 1024;

const $ = (s) => document.querySelector(s);
const el = (t, c, txt) => { const n = document.createElement(t); if (c) n.className = c; if (txt != null) n.textContent = txt; return n; };

/* ------------------------------------------------------------------ estado */

let token = localStorage.getItem('iptv_token') || '';
let info = null;                                  // dados do Worker (link, host)
let catalog = { live: [], vod: [], series: [] };  // catalogo bruto do provedor
let origCats = { live: [], vod: [], series: [] }; // categorias originais
let state = null;                                 // overlay (as suas edicoes)
let kind = 'live';
let curCat = 'all';
let view = [];                                    // indices visiveis no momento
let selected = new Set();
let lastClicked = -1;
let selCats = new Set();      // pastas marcadas para acao em massa
let lastCatClicked = -1;
let dragCats = false;
let selMode = localStorage.getItem('iptv_selmode') === '1';   // seleção de vários ligada?
let dirty = false;

/* ------------------------------------------------------------------ helpers */

function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), ms);
}

function modal(html, setup) {
  const m = $('#modal'), box = $('#modal-box');
  box.innerHTML = html;
  m.hidden = false;
  const close = () => { m.hidden = true; box.innerHTML = ''; };
  box.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', close));
  m.onclick = (e) => { if (e.target === m) close(); };
  if (setup) setup(box, close);
  const first = box.querySelector('input, select');
  if (first) setTimeout(() => first.focus(), 30);
  return close;
}

const prog = {
  open(title) {
    $('#prog-title').textContent = title;
    $('#prog-msg').textContent = '';
    $('#prog-log').textContent = '';
    $('#prog-fill').style.width = '0%';
    $('#prog-close').hidden = true;
    $('#progress').hidden = false;
  },
  set(pct, msg) {
    $('#prog-fill').style.width = Math.max(0, Math.min(100, pct)) + '%';
    if (msg) $('#prog-msg').textContent = msg;
  },
  log(line) {
    const l = $('#prog-log');
    l.textContent += line + '\n';
    l.scrollTop = l.scrollHeight;
  },
  done(msg) {
    $('#prog-fill').style.width = '100%';
    $('#prog-msg').textContent = msg;
    $('#prog-close').hidden = false;
  },
  close() { $('#progress').hidden = true; },
};
$('#prog-close').addEventListener('click', () => prog.close());

/* ---------------------------------------------------------------- API do Worker */

async function api(path, opts = {}) {
  const res = await fetch('/api/admin' + path, {
    ...opts,
    headers: { authorization: 'Bearer ' + token, ...(opts.headers || {}) },
    duplex: opts.body ? 'half' : undefined,
  });
  if (res.status === 401) { logout(); throw new Error('Sessão expirada'); }
  if (!res.ok) throw new Error(`${path} → HTTP ${res.status}`);
  return res;
}

const apiJson = (path, opts) => api(path, opts).then((r) => r.json());

/* -------------------------------------------------------------- IndexedDB */

function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('iptv-editor', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key, value) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(value, key);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

async function idbGet(key) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readonly');
    const r = tx.objectStore('kv').get(key);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/* --------------------------------------------------------- modelo derivado */

const idOf = (k, it) => String(k === 'series' ? it.series_id : it.stream_id);

function newState() {
  return { v: 1, cats: { live: [], vod: [], series: [] }, items: { live: {}, vod: {}, series: {} }, opts: { m3uSeries: false } };
}

/** Na primeira vez, as pastas do provedor viram as suas pastas. */
function seedCats(k) {
  if (state.cats[k] && state.cats[k].length) return;
  state.cats[k] = origCats[k].map((c) => ({ id: String(c.category_id), name: c.category_name, hidden: false }));
}

const catsOf = (k) => state.cats[k] || [];
const catById = (k, id) => catsOf(k).find((c) => c.id === String(id));
const ov = (k, id) => state.items[k][id];

function effName(k, it) {
  const o = ov(k, idOf(k, it));
  return (o && o.n) || it.name || it.title || '';
}

function effCat(k, it) {
  const o = ov(k, idOf(k, it));
  if (o && o.c) return o.c;
  const orig = String(it.category_id ?? '');
  return catById(k, orig) ? orig : UNCAT;
}

function isHidden(k, it) {
  const o = ov(k, idOf(k, it));
  if (o && o.h) return true;
  const c = catById(k, effCat(k, it));
  return !!(c && c.hidden);
}

/** Posicao do item dentro da pasta. Sem ajuste manual, vale a ordem do provedor. */
const ordOf = (k, it, idx) => {
  const o = ov(k, idOf(k, it));
  return o && o.o != null ? o.o : idx;
};

/* A ordenacao completa e cara com 27 mil itens, entao fica em cache ate mudar. */
let orderCache = {};
const invalidateOrder = (k) => { if (k) delete orderCache[k]; else orderCache = {}; if (!k || k === 'live') grupoCache = null; };

/** Itens na ordem em que o player vai mostrar: pasta por pasta, na ordem da barra lateral. */
function sortedIndices(k) {
  if (orderCache[k]) return orderCache[k];
  const arr = catalog[k];
  const pos = new Map(catsOf(k).map((c, i) => [c.id, i]));
  const cat = new Int32Array(arr.length);
  const ord = new Float64Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    cat[i] = pos.has(effCat(k, arr[i])) ? pos.get(effCat(k, arr[i])) : 0x7fffffff;
    ord[i] = ordOf(k, arr[i], i);
  }
  const idx = Array.from(arr, (_, i) => i);
  idx.sort((a, b) => cat[a] - cat[b] || ord[a] - ord[b] || a - b);
  orderCache[k] = idx;
  return idx;
}

function patch(k, id, changes) {
  const cur = state.items[k][id] || {};
  const next = { ...cur, ...changes };
  for (const key of Object.keys(next)) if (next[key] == null) delete next[key];
  if (Object.keys(next).length) state.items[k][id] = next;
  else delete state.items[k][id];
  dirty = true;
  invalidateOrder(k);
}

/** Pasta "Sem pasta" so aparece quando ha itens nela. */
function ensureUncat(k) {
  const has = catalog[k].some((it) => effCat(k, it) === UNCAT);
  const exists = catById(k, UNCAT);
  if (has && !exists) state.cats[k].push({ id: UNCAT, name: 'Sem pasta', hidden: false });
  if (!has && exists) state.cats[k] = state.cats[k].filter((c) => c.id !== UNCAT);
}

function counts(k) {
  const map = new Map();
  // Canal com varias versoes conta uma vez so.
  if (k === 'live') {
    for (const g of grupos().porChave.values()) {
      const c = effCat(k, catalog.live[g[0]]);
      map.set(c, (map.get(c) || 0) + 1);
    }
    return map;
  }
  for (const it of catalog[k]) {
    const c = effCat(k, it);
    map.set(c, (map.get(c) || 0) + 1);
  }
  return map;
}

/* ------------------------------------------ canais com varias versoes */

/*
 * "GNT HD", "GNT FHD" e "GNT SD" sao o mesmo canal: no editor viram uma linha
 * so, e tudo o que se faz nela vale para todas as versoes (tudo ou nada). Qual
 * versao toca, quem escolhe e o app da TV, pela qualidade e pela rapidez.
 */
const QUALIDADE = /\b(fhd|full\s*hd|uhd|4k|hd|sd|h\.?265|hevc)\b/gi;

/** Mesmo criterio do app da TV para juntar as versoes. */
function chaveCanal(nome) {
  const s = String(nome || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/\+/g, ' plus ').replace(QUALIDADE, ' ').replace(/[^a-z0-9]+/g, ' ').replace(/\b0+(\d)/g, '$1').trim();
  return s || String(nome);
}

/** "BAND SPORTS - HD ²" -> { base: "BAND SPORTS", q: "HD ²" }. */
function separarQualidade(nome) {
  const m = String(nome).match(/^(.*?)[\s-]*\b((?:fhd|full\s*hd|uhd|4k|hd|sd|h\.?265|hevc)\b.*)$/i);
  return m && m[1].trim() ? { base: m[1].trim(), q: m[2].trim() } : { base: String(nome).trim(), q: '' };
}

let grupoCache = null;

/** Canais ao vivo agrupados, na ordem da lista; o primeiro de cada grupo e o que aparece. */
function grupos() {
  if (grupoCache) return grupoCache;
  const porChave = new Map();
  const doItem = new Map();
  for (const i of sortedIndices('live')) {
    const it = catalog.live[i];
    const k = chaveCanal(effName('live', it));
    if (!porChave.has(k)) porChave.set(k, []);
    porChave.get(k).push(i);
    doItem.set(idOf('live', it), porChave.get(k));
  }
  return (grupoCache = { porChave, doItem });
}

/** Todas as versoes do canal (fora de Ao Vivo, so o proprio item). */
function versoes(k, it) {
  if (k !== 'live') return [it];
  return (grupos().doItem.get(idOf(k, it)) || []).map((i) => catalog.live[i]);
}

/**
 * Mantem as versoes de cada canal juntas: mesma pasta e, ocultas, todas ou
 * nenhuma. Na primeira vez, canal meio oculto fica todo visivel. Depois, versao
 * nova que o provedor mandar segue o que o canal ja tinha.
 */
function unificarCanais() {
  const primeira = !state.opts.liveGroups;
  let mudou = 0;
  for (const g of [...grupos().porChave.values()]) {
    if (g.length < 2) continue;
    const its = g.map((i) => catalog.live[i]);
    const visiveis = its.filter((it) => !isHidden('live', it));
    const ref = primeira
      ? visiveis[0] || its[0]
      : its.find((it) => ov('live', idOf('live', it))?.c) || its.find((it) => ov('live', idOf('live', it))) || its[0];
    const cat = effCat('live', ref);
    // Ocultar e por versao (h); a pasta oculta ja vale para todas.
    const oculto = primeira ? null : its.some((it) => ov('live', idOf('live', it))?.h);
    for (const it of its) {
      const id = idOf('live', it);
      const ch = {};
      if (effCat('live', it) !== cat) ch.c = cat;
      const h = !!ov('live', id)?.h;
      if (primeira ? h && visiveis.length : h !== oculto) ch.h = primeira ? null : oculto ? 1 : null;
      if (Object.keys(ch).length) {
        patch('live', id, ch);
        mudou++;
      }
    }
  }
  if (primeira) {
    state.opts.liveGroups = 1;
    dirty = true;
  }
  return mudou;
}

/* ------------------------------------------------------------------ render */

function renderTabs() {
  for (const k of KINDS) $('#c-' + k).textContent = catalog[k].length.toLocaleString('pt-BR');
  $$('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.kind === kind));
}
const $$ = (s) => Array.from(document.querySelectorAll(s));

// no celular as pastas ficam numa gaveta; escolher uma pasta fecha a gaveta
function closeDrawer() { document.body.classList.remove('drawer-open'); }

function renderCats() {
  ensureUncat(kind);
  const ul = $('#cat-list');
  const filter = $('#cat-search').value.trim().toLowerCase();
  const cnt = counts(kind);
  ul.innerHTML = '';

  const all = el('li', curCat === 'all' ? 'active' : '');
  all.append(el('span', 'grip', ' '), el('span', 'cname', 'Todos os itens'),
             el('span', 'cnum', (kind === 'live' ? grupos().porChave.size : catalog[kind].length).toLocaleString('pt-BR')));
  all.addEventListener('click', () => { curCat = 'all'; clearSel(); renderCats(); renderList(); closeDrawer(); });
  bindCatDrop(all, null);
  ul.append(all);

  const visiveis = [];  // o que esta a vista, para o shift funcionar com filtro

  const atual = catsOf(kind).find((c) => c.id === curCat);
  $('#cur-folder').textContent = atual ? atual.name : 'Todos os itens';

  catsOf(kind).forEach((c, i) => {
    if (filter && !c.name.toLowerCase().includes(filter)) return;
    const pos = visiveis.length;
    visiveis.push(c.id);

    const li = el('li', (curCat === c.id ? 'active ' : '') +
                        (selCats.has(c.id) ? 'selcat ' : '') +
                        (c.hidden ? 'hidden-cat' : ''));
    li.draggable = true;
    li.dataset.index = i;

    const cb = el('input', 'ccheck');
    cb.type = 'checkbox';
    cb.checked = selCats.has(c.id);
    cb.addEventListener('click', (e) => { e.stopPropagation(); toggleCat(c.id, pos, e, visiveis); });
    li.append(cb);

    li.append(el('span', 'grip', '⠿'), el('span', 'cname', c.name),
              el('span', 'cnum', (cnt.get(c.id) || 0).toLocaleString('pt-BR')));

    const menu = el('button', 'row-menu', '⋯');
    menu.title = 'Opções da pasta';
    menu.addEventListener('click', (e) => { e.stopPropagation(); catMenu(c); });
    li.append(menu);

    li.addEventListener('click', (e) => {
      // no modo de seleção, qualquer ponto da linha marca/desmarca
      if (selMode || e.shiftKey || e.metaKey || e.ctrlKey) {
        toggleCat(c.id, pos, e, visiveis);
        return;
      }
      // fora dele, abrir a pasta já a deixa pronta para a barra de edição
      curCat = c.id;
      selCats.clear(); selCats.add(c.id);
      clearSel(); renderCats(); renderList(); closeDrawer();
    });
    li.addEventListener('dblclick', () => renameCat(c));

    // reordenar pastas
    li.addEventListener('dragstart', (e) => {
      if (dragItems) return;
      if (!selCats.has(c.id)) { selCats.clear(); selCats.add(c.id); renderCats(); }
      dragCats = true;
      e.dataTransfer.setData('text/cat', c.id);
      e.dataTransfer.effectAllowed = 'move';
      li.classList.add('dragging');
    });
    li.addEventListener('dragend', () => { dragCats = false; li.classList.remove('dragging'); });
    bindCatDrop(li, c);
    ul.append(li);
  });

  const vis = catsOf(kind).filter((c) => !c.hidden).length;
  $('#side-foot').textContent = `${catsOf(kind).length} pastas · ${vis} visíveis`;

  const n = selCats.size;
  $$('.subbar [data-cact]').forEach((b) => { b.disabled = n === 0; });
  const info = $('#cat-bulk-info');
  info.classList.toggle('on', n > 0);
  info.textContent = n
    ? `${n} pasta${n > 1 ? 's' : ''} · ` +
      `${catalog[kind].filter((it) => selCats.has(effCat(kind, it))).length.toLocaleString('pt-BR')} itens`
    : selMode ? 'Clique nas pastas que quer editar'
              : 'Clique numa pasta para editá-la';
  $('#cat-sel-all').checked = n > 0 && n === visiveis.length;
}

/* -------------------------------------------------- selecao de pastas */

function toggleCat(id, pos, e, visiveis) {
  if (e.shiftKey && lastCatClicked >= 0 && visiveis) {
    const [a, b] = [Math.min(lastCatClicked, pos), Math.max(lastCatClicked, pos)];
    for (let x = a; x <= b; x++) selCats.add(visiveis[x]);
  } else {
    selCats.has(id) ? selCats.delete(id) : selCats.add(id);
  }
  lastCatClicked = pos;
  renderCats();
}

const clearCatSel = () => { selCats.clear(); lastCatClicked = -1; };
const selectedCats = () => catsOf(kind).filter((c) => selCats.has(c.id));

/** Uma pasta aceita tanto itens arrastados quanto outra pasta (reordenar). */
function bindCatDrop(node, cat) {
  node.addEventListener('dragover', (e) => {
    if (!dragItems && !e.dataTransfer.types.includes('text/cat')) return;
    if (dragItems && !cat) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    node.classList.add('drop');
  });
  node.addEventListener('dragleave', () => node.classList.remove('drop'));
  node.addEventListener('drop', (e) => {
    e.preventDefault();
    node.classList.remove('drop');

    if (dragItems && cat) { moveSelectedTo(cat.id); return; }

    const from = e.dataTransfer.getData('text/cat');
    if (!from) return;
    moverPastas(cat ? cat.id : null);
  });
}

/** Numeros de ordem da pasta, ja na sequencia atual. */
function ordensDaPasta(k, catId, excluir) {
  const out = [];
  for (const i of sortedIndices(k)) {
    const it = catalog[k][i];
    if (effCat(k, it) !== catId) continue;
    if (excluir && excluir.has(idOf(k, it))) continue;
    out.push({ i, ord: ordOf(k, it, i) });
  }
  return out;
}

/** Reescreve a pasta com 0,1,2… quando as frações ficam pequenas demais. */
function normalizarPasta(k, catId) {
  ordensDaPasta(k, catId).forEach((e, n) => patch(k, idOf(k, catalog[k][e.i]), { o: n }));
}

/** Solta os itens selecionados antes (ou depois) da linha alvo. */
function soltarItensEm(alvoIdx, depois) {
  const ids = new Set(selectedItems().map((it) => idOf(kind, it)));
  if (!ids.size) return;
  const alvo = catalog[kind][alvoIdx];
  const destCat = effCat(kind, alvo);

  const restantes = ordensDaPasta(kind, destCat, ids);
  let at = restantes.findIndex((e) => e.i === alvoIdx);
  if (at < 0) at = restantes.length - 1;
  const insercao = depois ? at + 1 : at;

  const prev = insercao > 0 ? restantes[insercao - 1].ord : null;
  const next = insercao < restantes.length ? restantes[insercao].ord : null;

  let lo, hi;
  if (prev === null && next === null) { lo = 0; hi = ids.size + 1; }
  else if (prev === null) { lo = next - 1; hi = next; }
  else if (next === null) { lo = prev; hi = prev + 1; }
  else { lo = prev; hi = next; }

  if (hi - lo < 1e-6) {            // frações no limite: renumera e refaz
    normalizarPasta(kind, destCat);
    soltarItensEm(alvoIdx, depois);
    return;
  }

  const passo = (hi - lo) / (ids.size + 1);
  const movidos = sortedIndices(kind).filter((i) => ids.has(idOf(kind, catalog[kind][i])));
  movidos.forEach((i, n) => patch(kind, idOf(kind, catalog[kind][i]), { o: lo + passo * (n + 1), c: destCat }));

  renderCats(); renderList();
  toast(`${movidos.length} item(ns) reposicionado(s)`);
}

/** Manda os selecionados para o começo ou para o fim das suas pastas. */
function itensParaExtremo(topo) {
  const items = selectedItems();
  if (!items.length) return;
  const porPasta = new Map();
  for (const it of items) {
    const c = effCat(kind, it);
    if (!porPasta.has(c)) porPasta.set(c, []);
    porPasta.get(c).push(it);
  }
  const ids = new Set(items.map((it) => idOf(kind, it)));

  for (const [c, lista] of porPasta) {
    const outros = ordensDaPasta(kind, c, ids);
    let base;
    if (!outros.length) base = 0;
    else if (topo) base = outros.reduce((m, e) => Math.min(m, e.ord), Infinity) - lista.length;
    else base = outros.reduce((m, e) => Math.max(m, e.ord), -Infinity) + 1;
    lista.forEach((it, n) => patch(kind, idOf(kind, it), { o: base + n }));
  }
  renderList();
  toast(`${items.length} item(ns) no ${topo ? 'começo' : 'fim'} da pasta`);
}

/** Reordena: as pastas selecionadas vao para antes de `destinoId` (ou para o topo). */
function moverPastas(destinoId) {
  const list = state.cats[kind];
  const movendo = list.filter((c) => selCats.has(c.id));
  if (!movendo.length || (destinoId && selCats.has(destinoId))) return;

  const resto = list.filter((c) => !selCats.has(c.id));
  const at = destinoId ? resto.findIndex((c) => c.id === destinoId) : 0;
  resto.splice(at < 0 ? resto.length : at, 0, ...movendo);
  state.cats[kind] = resto;
  dirty = true;
  invalidateOrder(kind);
  renderCats();
}

function computeView() {
  const q = $('#item-search').value.trim().toLowerCase();
  const showHidden = $('#show-hidden').checked;
  view = [];
  const arr = catalog[kind];
  for (const i of sortedIndices(kind)) {
    const it = arr[i];
    if (kind === 'live' && grupos().doItem.get(idOf(kind, it))[0] !== i) continue;
    if (curCat !== 'all' && effCat(kind, it) !== curCat) continue;
    if (!showHidden && isHidden(kind, it)) continue;
    if (q && !effName(kind, it).toLowerCase().includes(q)) continue;
    view.push(i);
  }
}

function renderList() {
  computeView();
  $('#list-spacer').style.height = view.length * ROW_H + 'px';
  $('#list-empty').hidden = view.length > 0;
  if (!view.length) {
    $('#list-empty').textContent = catalog[kind].length
      ? 'Nenhum item aqui com os filtros atuais.'
      : 'Catálogo vazio. Clique em ↻ Sincronizar.';
  }
  drawRows();
  updateSelInfo();
}

/** Desenha apenas as linhas visiveis — a lista pode ter 27 mil itens. */
function drawRows() {
  const wrap = $('#list-wrap'), rows = $('#list-rows');
  const start = Math.max(0, Math.floor(wrap.scrollTop / ROW_H) - 6);
  const end = Math.min(view.length, start + Math.ceil(wrap.clientHeight / ROW_H) + 12);
  rows.style.transform = `translateY(${start * ROW_H}px)`;
  rows.innerHTML = '';

  for (let vi = start; vi < end; vi++) {
    const i = view[vi];
    const it = catalog[kind][i];
    const id = idOf(kind, it);
    const o = ov(kind, id);
    const hidden = isHidden(kind, it);

    const row = el('div', 'row' + (selected.has(id) ? ' sel' : '') + (hidden ? ' item-hidden' : ''));
    row.draggable = true;
    row.dataset.vi = vi;
    row.dataset.id = id;

    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = selected.has(id);
    cb.addEventListener('click', (e) => { e.stopPropagation(); marcar(id, vi, e); });
    row.append(cb);

    const vers = versoes(kind, it);
    const name = el('span', 'rname', vers.length > 1 ? separarQualidade(effName(kind, it)).base : effName(kind, it));
    if (vers.length > 1) name.append(el('span', 'versions', `${vers.length} versões`));
    if (o && o.n) name.append(el('span', 'edited', '✎'));
    row.append(name);

    const c = catById(kind, effCat(kind, it));
    row.append(el('span', 'rcat', c ? c.name : '—'));

    row.addEventListener('click', (e) => toggle(id, vi, e));
    row.addEventListener('dblclick', () => renameOne(it));

    // soltar sobre uma linha reposiciona; a metade de cima insere antes
    row.addEventListener('dragover', (e) => {
      if (!dragItems || selected.has(id)) return;
      e.preventDefault();
      const r = row.getBoundingClientRect();
      const depois = e.clientY - r.top > r.height / 2;
      row.classList.toggle('drop-after', depois);
      row.classList.toggle('drop-before', !depois);
    });
    row.addEventListener('dragleave', () => row.classList.remove('drop-before', 'drop-after'));
    row.addEventListener('drop', (e) => {
      if (!dragItems || selected.has(id)) return;
      e.preventDefault();
      const depois = row.classList.contains('drop-after');
      row.classList.remove('drop-before', 'drop-after');
      soltarItensEm(i, depois);
    });
    row.addEventListener('dragstart', (e) => {
      if (!selected.has(id)) { selected.clear(); selected.add(id); refreshSelClasses(); }
      dragItems = true;
      e.dataTransfer.setData('text/items', '1');
      e.dataTransfer.effectAllowed = 'move';
    });
    row.addEventListener('dragend', () => { dragItems = false; });
    rows.append(row);
  }
}

let dragItems = false;
$('#list-wrap').addEventListener('scroll', () => drawRows(), { passive: true });

/* --------------------------------------------------------------- selecao */

function toggle(id, vi, e) {
  // no modo de seleção, clicar em qualquer ponto da linha soma ou tira
  if (selMode && !e.shiftKey) { marcar(id, vi, e); return; }
  if (e.shiftKey && lastClicked >= 0) {
    const [a, b] = [Math.min(lastClicked, vi), Math.max(lastClicked, vi)];
    for (let x = a; x <= b; x++) selected.add(idOf(kind, catalog[kind][view[x]]));
  } else if (e.metaKey || e.ctrlKey) {
    selected.has(id) ? selected.delete(id) : selected.add(id);
  } else {
    if (selected.size === 1 && selected.has(id)) selected.delete(id);
    else { selected.clear(); selected.add(id); }
  }
  lastClicked = vi;
  drawRows();
  updateSelInfo();
}

/** Checkbox: soma ou tira da selecao. Nunca zera o que ja estava marcado. */
function marcar(id, vi, e) {
  if (e.shiftKey && lastClicked >= 0) {
    const [a, b] = [Math.min(lastClicked, vi), Math.max(lastClicked, vi)];
    const ligar = !selected.has(id);
    for (let x = a; x <= b; x++) {
      const xid = idOf(kind, catalog[kind][view[x]]);
      ligar ? selected.add(xid) : selected.delete(xid);
    }
  } else {
    selected.has(id) ? selected.delete(id) : selected.add(id);
  }
  lastClicked = vi;
  drawRows();
  updateSelInfo();
}

/** Atualiza o destaque da selecao sem recriar as linhas (o arrasto depende disso). */
function refreshSelClasses() {
  for (const row of $$('#list-rows .row')) {
    const on = selected.has(row.dataset.id);
    row.classList.toggle('sel', on);
    const cb = row.querySelector('input[type=checkbox]');
    if (cb) cb.checked = on;
  }
  updateSelInfo();
}

function clearSel() { selected.clear(); lastClicked = -1; updateSelInfo(); }

function updateSelInfo() {
  const n = selected.size;
  $('#sel-info').textContent = n
    ? `${n.toLocaleString('pt-BR')} selecionado${n > 1 ? 's' : ''} · ${view.length.toLocaleString('pt-BR')} exibidos`
    : `${view.length.toLocaleString('pt-BR')} itens exibidos` +
      (selMode ? ' · clique para ir marcando' : '');
  $$('#bulkbar button').forEach((b) => { b.disabled = n === 0; });
  $('#sel-all').checked = n > 0 && n === view.length;
}

function selectedItems() {
  const set = selected;
  const out = catalog[kind].filter((it) => set.has(idOf(kind, it)));
  if (kind !== 'live') return out;
  const todas = new Map();
  for (const it of out) for (const v of versoes(kind, it)) todas.set(idOf(kind, v), v);
  return [...todas.values()];
}

/* ---------------------------------------------------------------- acoes */

function moveSelectedTo(catId) {
  const items = selectedItems();
  for (const it of items) patch(kind, idOf(kind, it), { c: catId });
  toast(`${items.length} item(ns) movido(s) para "${catById(kind, catId).name}"`);
  clearSel();
  renderCats();
  renderList();
}

function pickFolder(title, onPick) {
  modal(
    `<h2>${title}</h2><input type="search" id="pf-q" placeholder="Filtrar pastas…">
     <div class="pick-list" id="pf-list" style="margin-top:10px"></div>
     <div class="modal-actions"><button data-close class="ghost">Cancelar</button></div>`,
    (box, close) => {
      const list = box.querySelector('#pf-list');
      const draw = () => {
        const q = box.querySelector('#pf-q').value.trim().toLowerCase();
        list.innerHTML = '';
        for (const c of catsOf(kind)) {
          if (q && !c.name.toLowerCase().includes(q)) continue;
          const d = el('div', '', c.name);
          d.addEventListener('click', () => { close(); onPick(c.id); });
          list.append(d);
        }
      };
      box.querySelector('#pf-q').addEventListener('input', draw);
      draw();
    }
  );
}

function renameOne(it) {
  const vers = versoes(kind, it);
  if (vers.length > 1) return renameChannel(vers);
  const id = idOf(kind, it);
  modal(
    `<h2>Renomear</h2><label>Nome</label>
     <input type="text" id="rn" value="${escapeHtml(effName(kind, it))}">
     <div class="modal-actions">
       <button data-close class="ghost">Cancelar</button>
       <button id="rn-reset" class="ghost">Restaurar original</button>
       <button id="rn-ok" class="primary">Salvar</button>
     </div>`,
    (box, close) => {
      const input = box.querySelector('#rn');
      const save = () => { patch(kind, id, { n: input.value.trim() || null }); close(); renderList(); };
      box.querySelector('#rn-ok').addEventListener('click', save);
      box.querySelector('#rn-reset').addEventListener('click', () => { patch(kind, id, { n: null }); close(); renderList(); });
      onEnter(input, save);
    }
  );
}

/** Monta a funcao que transforma um nome, a partir dos valores ja lidos da tela. */
/** Renomeia o canal inteiro: "GNT" vira "GNT HD", "GNT FHD"... (a TV usa a qualidade para escolher). */
function renameChannel(vers) {
  modal(
    `<h2>Renomear canal</h2><label>Nome (vale para as ${vers.length} versões)</label>
     <input type="text" id="rn" value="${escapeHtml(separarQualidade(effName(kind, vers[0])).base)}">
     <div class="modal-actions">
       <button data-close class="ghost">Cancelar</button>
       <button id="rn-reset" class="ghost">Restaurar original</button>
       <button id="rn-ok" class="primary">Salvar</button>
     </div>`,
    (box, close) => {
      const input = box.querySelector('#rn');
      const save = () => {
        const base = input.value.trim();
        if (!base) return;
        for (const v of vers) {
          const q = separarQualidade(v.name || '').q;
          const nome = q ? `${base} ${q}` : base;
          patch(kind, idOf(kind, v), { n: nome === v.name ? null : nome });
        }
        close();
        renderCats(); renderList();
      };
      box.querySelector('#rn-ok').addEventListener('click', save);
      box.querySelector('#rn-reset').addEventListener('click', () => {
        for (const v of vers) patch(kind, idOf(kind, v), { n: null });
        close(); renderCats(); renderList();
      });
      onEnter(input, save);
    }
  );
}

function criarTransformador({ achar, trocar, apagar, prefixo, sufixo, regex, caixa }) {
  return (nome) => {
    let out = nome;
    if (achar) {
      const por = apagar ? '' : trocar;
      try {
        if (regex) out = out.replace(new RegExp(achar, caixa ? 'g' : 'gi'), por);
        else if (caixa) out = out.split(achar).join(por);
        else out = out.replace(new RegExp(achar.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), por);
      } catch { /* expressao invalida: nao mexe no nome */ }
    }
    return (prefixo + out + sufixo).replace(/\s{2,}/g, ' ').trim();
  };
}

/** Caixa de localizar/substituir, usada tanto para itens quanto para pastas. */
function dialogRenomear(titulo, amostras, onApply) {
  modal(
    `<h2>${titulo}</h2>

     <label>Localizar</label>
     <input type="text" id="br-find" placeholder="texto que você quer achar no nome">

     <label>Substituir por</label>
     <input type="text" id="br-repl" placeholder="deixe vazio e marque a opção abaixo para apagar">

     <label class="chk" style="margin-top:10px">
       <input type="checkbox" id="br-del"> 🗑 Apagar o texto encontrado (não colocar nada no lugar)
     </label>

     <label>Adicionar antes / depois</label>
     <div class="field-row">
       <input type="text" id="br-pre" placeholder="prefixo">
       <input type="text" id="br-suf" placeholder="sufixo">
     </div>

     <label class="chk" style="margin-top:10px">
       <input type="checkbox" id="br-case"> Diferenciar maiúsculas de minúsculas
     </label>
     <label class="chk" style="margin-top:6px">
       <input type="checkbox" id="br-re"> "Localizar" é uma expressão regular
     </label>

     <div class="preview" id="br-prev"></div>

     <div class="modal-actions">
       <button data-close class="ghost">Cancelar</button>
       <button id="br-ok" class="primary">Aplicar</button>
     </div>`,
    (box, close) => {
      const get = (q) => box.querySelector(q);

      const lerCampos = () => ({
        achar: get('#br-find').value,
        trocar: get('#br-repl').value,
        apagar: get('#br-del').checked,
        prefixo: get('#br-pre').value,
        sufixo: get('#br-suf').value,
        regex: get('#br-re').checked,
        caixa: get('#br-case').checked,
      });

      const preview = () => {
        const campos = lerCampos();
        get('#br-repl').disabled = campos.apagar;
        const build = criarTransformador(campos);

        const mudam = amostras.filter((n) => build(n) && build(n) !== n).length;
        const ok = get('#br-ok');
        ok.disabled = mudam === 0;

        const linhas = amostras
          .filter((n) => build(n) !== n)
          .slice(0, 3)
          .map((n) => `<div><span class="de">${escapeHtml(n)}</span> → <span class="para">${escapeHtml(build(n)) || '<em>(vazio — será ignorado)</em>'}</span></div>`)
          .join('');

        get('#br-prev').innerHTML = mudam
          ? `<div class="prev-head">${mudam} de ${amostras.length} vão mudar:</div>${linhas}`
          : '<div class="prev-head muted">Nada muda com esses valores.</div>';
      };

      box.querySelectorAll('input').forEach((i) => {
        i.addEventListener('input', preview);
        i.addEventListener('change', preview);
      });
      preview();

      get('#br-ok').addEventListener('click', () => {
        // ler ANTES de fechar: o close() apaga o conteudo do modal
        const build = criarTransformador(lerCampos());
        close();
        onApply(build);
      });
    }
  );
}

function bulkRename() {
  const items = selectedItems();
  dialogRenomear(`Renomear ${items.length} item(ns)`, items.map((it) => effName(kind, it)), (build) => {
    let n = 0;
    for (const it of items) {
      const atual = effName(kind, it);
      const novo = build(atual);
      if (novo && novo !== atual) { patch(kind, idOf(kind, it), { n: novo }); n++; }
    }
    renderList();
    toast(`${n} nome(s) alterado(s)`);
  });
}

function catMenu(c) {
  modal(
    `<h2>${escapeHtml(c.name)}</h2>
     <div class="pick-list">
       <div data-a="rename">✏️ Renomear pasta</div>
       <div data-a="toggle">${c.hidden ? '👁 Mostrar' : '🚫 Ocultar'} pasta na lista publicada</div>
       <div data-a="selectall">☑️ Selecionar todos os itens desta pasta</div>
       <div data-a="empty">📤 Mover todos os itens para outra pasta</div>
       <div data-a="delete" style="color:var(--danger)">🗑 Excluir pasta (itens vão para "Sem pasta")</div>
     </div>
     <div class="modal-actions"><button data-close class="ghost">Fechar</button></div>`,
    (box, close) => {
      box.querySelectorAll('[data-a]').forEach((d) =>
        d.addEventListener('click', () => {
          const a = d.dataset.a;
          close();
          if (a === 'rename') renameCat(c);
          if (a === 'toggle') { c.hidden = !c.hidden; dirty = true; renderCats(); renderList(); }
          if (a === 'selectall') {
            selected.clear();
            for (const it of catalog[kind]) if (effCat(kind, it) === c.id) selected.add(idOf(kind, it));
            curCat = c.id; renderCats(); renderList();
          }
          if (a === 'empty') {
            pickFolder('Mover todos para…', (target) => {
              let n = 0;
              for (const it of catalog[kind]) if (effCat(kind, it) === c.id) { patch(kind, idOf(kind, it), { c: target }); n++; }
              renderCats(); renderList(); toast(`${n} item(ns) movido(s)`);
            });
          }
          if (a === 'delete') {
            for (const it of catalog[kind]) if (effCat(kind, it) === c.id) patch(kind, idOf(kind, it), { c: UNCAT });
            state.cats[kind] = state.cats[kind].filter((x) => x.id !== c.id);
            dirty = true;
            invalidateOrder(kind);
            if (curCat === c.id) curCat = 'all';
            renderCats(); renderList(); toast('Pasta excluída');
          }
        })
      );
    }
  );
}

/* ------------------------------------------- acoes em massa nas pastas */

function catBulkAction(act) {
  const cats = selectedCats();
  if (!cats.length) return;
  const ids = new Set(cats.map((c) => c.id));
  const itensDe = (idset) => catalog[kind].filter((it) => idset.has(effCat(kind, it)));

  if (act === 'hide' || act === 'show') {
    for (const c of cats) c.hidden = act === 'hide';
    dirty = true;
    invalidateOrder(kind);
    renderCats(); renderList();
    toast(`${cats.length} pasta(s) ${act === 'hide' ? 'ocultada(s)' : 'exibida(s)'}`);
    return;
  }

  if (act === 'rename') {
    dialogRenomear(`Renomear ${cats.length} pasta(s)`, cats.map((c) => c.name), (build) => {
      let n = 0;
      for (const c of cats) {
        const novo = build(c.name);
        if (novo && novo !== c.name) { c.name = novo; n++; }
      }
      dirty = true;
      renderCats(); renderList();
      toast(`${n} pasta(s) renomeada(s)`);
    });
    return;
  }

  if (act === 'merge') {
    if (cats.length < 2) { toast('Selecione ao menos 2 pastas para mesclar'); return; }
    const destino = cats[0];
    const total = itensDe(ids).length;
    modal(
      `<h2>Mesclar ${cats.length} pastas</h2>
       <p class="muted" style="font-size:13px">
         ${total.toLocaleString('pt-BR')} itens vão para uma única pasta. As outras ${cats.length - 1} são removidas.
       </p>
       <div class="pick-list" style="margin:12px 0;max-height:150px">
         ${cats.map((c) => `<div style="cursor:default">${escapeHtml(c.name)}</div>`).join('')}
       </div>
       <label>Nome da pasta final</label>
       <input type="text" id="mg-nome" value="${escapeHtml(destino.name)}">
       <div class="modal-actions">
         <button data-close class="ghost">Cancelar</button>
         <button id="mg-ok" class="primary">Mesclar</button>
       </div>`,
      (box, close) => {
        const input = box.querySelector('#mg-nome');
        const go = () => {
          for (const it of itensDe(ids)) patch(kind, idOf(kind, it), { c: destino.id });
          destino.name = input.value.trim() || destino.name;
          state.cats[kind] = state.cats[kind].filter((c) => c.id === destino.id || !ids.has(c.id));
          dirty = true;
          invalidateOrder(kind);
          clearCatSel();
          if (!catById(kind, curCat)) curCat = 'all';
          close(); renderCats(); renderList();
          toast(`${total.toLocaleString('pt-BR')} itens reunidos em "${destino.name}"`);
        };
        box.querySelector('#mg-ok').addEventListener('click', go);
        onEnter(input, go);
      }
    );
    return;
  }

  if (act === 'moveto') {
    const itens = itensDe(ids);
    pickFolder(`Mover ${itens.length.toLocaleString('pt-BR')} itens para…`, (target) => {
      if (ids.has(target)) { toast('Escolha uma pasta que não esteja selecionada'); return; }
      for (const it of itens) patch(kind, idOf(kind, it), { c: target });
      renderCats(); renderList();
      toast(`${itens.length.toLocaleString('pt-BR')} itens movidos`);
    });
    return;
  }

  if (act === 'top') { moverPastas(null); toast(`${cats.length} pasta(s) movida(s) para o topo`); return; }

  if (act === 'delete') {
    const itens = itensDe(ids);
    if (!confirm(
      `Excluir ${cats.length} pasta(s)?\n\n` +
      `${itens.length.toLocaleString('pt-BR')} itens vão para "Sem pasta" — nada é perdido, ` +
      `e você pode movê-los de volta depois.`
    )) return;
    for (const it of itens) patch(kind, idOf(kind, it), { c: UNCAT });
    state.cats[kind] = state.cats[kind].filter((c) => !ids.has(c.id));
    dirty = true;
    invalidateOrder(kind);
    clearCatSel();
    if (!catById(kind, curCat)) curCat = 'all';
    renderCats(); renderList();
    toast(`${cats.length} pasta(s) excluída(s)`);
    return;
  }

  if (act === 'none') { clearCatSel(); renderCats(); }
}

function renameCat(c) {
  modal(
    `<h2>Renomear pasta</h2><label>Nome</label><input type="text" id="cn" value="${escapeHtml(c.name)}">
     <div class="modal-actions"><button data-close class="ghost">Cancelar</button><button id="cn-ok" class="primary">Salvar</button></div>`,
    (box, close) => {
      const input = box.querySelector('#cn');
      const save = () => { const v = input.value.trim(); if (v) { c.name = v; dirty = true; } close(); renderCats(); renderList(); };
      box.querySelector('#cn-ok').addEventListener('click', save);
      onEnter(input, save);
    }
  );
}

function newCat() {
  modal(
    `<h2>Nova pasta</h2><label>Nome</label><input type="text" id="nc" placeholder="Ex.: Meus Favoritos">
     <div class="modal-actions"><button data-close class="ghost">Cancelar</button><button id="nc-ok" class="primary">Criar</button></div>`,
    (box, close) => {
      const input = box.querySelector('#nc');
      const save = () => {
        const v = input.value.trim();
        if (!v) return;
        const used = catsOf(kind).map((c) => Number(c.id)).filter((n) => n >= NEW_CAT_BASE && n < Number(UNCAT));
        const id = String(Math.max(NEW_CAT_BASE, ...used) + 1);
        state.cats[kind].unshift({ id, name: v, hidden: false });
        dirty = true;
        invalidateOrder(kind);
        close(); renderCats();
      };
      box.querySelector('#nc-ok').addEventListener('click', save);
      onEnter(input, save);
    }
  );
}

/**
 * Tira tudo das pastas da aba atual e junta numa pasta so, na ordem em que
 * aparece hoje — dai em diante e so ocultar/mostrar. O estado anterior da aba
 * fica guardado neste navegador para desfazer.
 */
async function flattenAll() {
  const k = kind;
  const total = catalog[k].length;
  if (!total) return toast('Sincronize antes: o catálogo está vazio.');
  const ocultos = catalog[k].filter((it) => isHidden(k, it)).length;
  const backup = await idbGet(`backup:${k}`).catch(() => null);
  const nome = { live: 'Canais', vod: 'Filmes', series: 'Séries' }[k];
  modal(
    `<h2>Juntar tudo numa pasta só</h2>
     <p>Os ${total.toLocaleString('pt-BR')} itens de ${LABEL[k]} saem das ${catsOf(k).length} pastas e
        ficam numa lista única, na mesma ordem de hoje.</p>
     <label class="chk"><input type="checkbox" id="fl-show" checked> Mostrar também os ${ocultos.toLocaleString('pt-BR')} que estão ocultos</label>
     <label>Nome da pasta</label><input type="text" id="fl-name" value="${nome}">
     <p class="muted">Nada vai para o app até você tocar em Publicar.${backup ? '' : ' Dá para desfazer depois por este mesmo botão, neste aparelho.'}</p>
     <div class="modal-actions">
       ${backup ? '<button id="fl-undo" class="ghost">↺ Desfazer a última junção</button>' : ''}
       <button data-close class="ghost">Cancelar</button><button id="fl-ok" class="primary">Juntar</button>
     </div>`,
    (box, close) => {
      box.querySelector('#fl-undo')?.addEventListener('click', async () => {
        const b = JSON.parse(backup);
        state.cats[k] = b.cats;
        state.items[k] = b.items;
        invalidateOrder(k);
        curCat = 'all'; clearCatSel(); clearSel();
        await saveState();
        close(); renderCats(); renderList();
        toast('Pastas de antes restauradas. Toque em Publicar para valer no app.', 5000);
      });
      box.querySelector('#fl-ok').addEventListener('click', async () => {
        const showAll = box.querySelector('#fl-show').checked;
        const name = box.querySelector('#fl-name').value.trim() || nome;
        await idbSet(`backup:${k}`, JSON.stringify({ at: Date.now(), cats: state.cats[k], items: state.items[k] }));
        // ordem e "esta oculto?" tem que ser lidos antes de as pastas sumirem
        const order = sortedIndices(k).slice();
        const hidden = new Set(showAll ? [] : order.filter((i) => isHidden(k, catalog[k][i])));
        const used = catsOf(k).map((c) => Number(c.id)).filter((n) => n >= NEW_CAT_BASE && n < Number(UNCAT));
        const id = String(Math.max(NEW_CAT_BASE, ...used) + 1);
        order.forEach((i, pos) => patch(k, idOf(k, catalog[k][i]), { c: id, o: pos, h: hidden.has(i) ? true : null }));
        state.cats[k] = [{ id, name, hidden: false }];
        invalidateOrder(k);
        curCat = 'all'; clearCatSel(); clearSel();
        await saveState();
        close(); renderCats(); renderList();
        toast(`Pronto: ${total.toLocaleString('pt-BR')} itens numa lista só. Toque em Publicar para valer no app.`, 6000);
      });
    }
  );
}

/** Enter confirma o campo. Alguns teclados/automacoes mandam 'Return'. */
function onEnter(input, fn) {
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === 'Return' || e.keyCode === 13) { e.preventDefault(); fn(); }
  });
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ------------------------------------------------------------ sincronizar */

const UPSTREAM = {
  live: { cats: 'get_live_categories', items: 'get_live_streams' },
  vod: { cats: 'get_vod_categories', items: 'get_vod_streams' },
  series: { cats: 'get_series_categories', items: 'get_series' },
};

/* ------------------------------------------------- fonte em lista M3U */

/**
 * Quando a fonte e uma lista M3U (sem usuario e senha), o editor monta o
 * catalogo sozinho: cada linha vira canal, filme ou episodio, e os episodios
 * sao agrupados em series. Cada item ganha um numero fixo (tirado do endereco
 * do video), para as suas edicoes continuarem valendo quando a lista atualizar.
 */
const modoM3u = () => info?.mode === 'm3u';

/** Numero positivo de 31 bits a partir de um texto (FNV-1a). */
function hash31(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return ((h >>> 0) % 2147483646) + 1;
}

/** Numero unico dentro do mapa; se colidir, anda para o proximo. */
function idLivre(usados, texto) {
  let id = hash31(texto);
  while (usados.has(id)) id = (id % 2147483646) + 1;
  usados.add(id);
  return id;
}

const attrM3u = (ex, nome) => (ex.match(new RegExp(`${nome}="([^"]*)"`, 'i')) || [])[1] || '';
const EP_M3U = /^(.*?)[\s\-–:|]*(?:S(\d{1,3})\s?E(\d{1,4})|T(\d{1,3})\s?E(\d{1,4})|(\d{1,2})x(\d{1,3}))\b\s*[-–:]?\s*(.*)$/i;
const EXT_VIDEO = /\.(mp4|mkv|avi|mov|m4v|wmv|flv|webm)$/i;

/** Decide o tipo pela URL (/movie/, /series/, extensao) e pelo nome da pasta. */
function tipoM3u(url, grupo, nome) {
  const path = url.replace(/[?#].*$/, '');
  if (/\/series\//i.test(path) || (EP_M3U.test(nome) && !/\/live\//i.test(path))) return 'ep';
  if (/\/movie\//i.test(path)) return 'vod';
  if (/\/live\//i.test(path)) return 'live';
  if (EXT_VIDEO.test(path)) return /s[eé]rie|novela|anime|desenho/i.test(grupo) && EP_M3U.test(nome) ? 'ep' : 'vod';
  if (/filme|movie|vod|cinema/i.test(grupo) && !/\.m3u8$|\.ts$/i.test(path)) return 'vod';
  return 'live';
}

/** Le a lista M3U (stream de texto) e devolve catalogo e pastas no formato Xtream. */
async function lerM3u(textStream, aoProgresso) {
  const cat = { live: [], vod: [], series: [] };
  const pastas = { live: new Map(), vod: new Map(), series: new Map() };
  const usados = { live: new Set(), vod: new Set(), series: new Set(), ep: new Set() };
  const seriePorNome = new Map();
  let epgUrl = '', extinf = null, rest = '', bytes = 0, lastPaint = 0, num = 0;

  const pasta = (k, nome) => {
    nome = nome || 'Sem grupo';
    if (!pastas[k].has(nome)) pastas[k].set(nome, String(hash31(`${k}|${nome}`) % 900000000 + 1000));
    return pastas[k].get(nome);
  };

  const linha = (l) => {
    if (l.startsWith('#EXTM3U')) { epgUrl = attrM3u(l, 'url-tvg') || attrM3u(l, 'x-tvg-url') || epgUrl; return; }
    if (l.startsWith('#EXTINF')) { extinf = l; return; }
    if (!l || l.startsWith('#') || !extinf) return;
    const ex = extinf; extinf = null;
    if (!/^(https?|rtmp|rtsp):\/\//i.test(l)) return;

    const q = ex.lastIndexOf('"');
    const titulo = ex.slice(ex.indexOf(',', q < 0 ? 0 : q) + 1).trim();
    const nome = titulo || attrM3u(ex, 'tvg-name') || 'Sem nome';
    const grupo = attrM3u(ex, 'group-title').trim();
    const logo = attrM3u(ex, 'tvg-logo');
    const chave = l.replace(/[?#].*$/, '');  // o endereco sem o token muda pouco entre atualizacoes
    const ext = (chave.match(/\.([a-z0-9]{2,4})$/i) || [])[1] || '';
    const tipo = tipoM3u(l, grupo, nome);

    if (tipo === 'live') {
      cat.live.push({ num: ++num, name: nome, stream_type: 'live', stream_id: idLivre(usados.live, chave), stream_icon: logo,
        epg_channel_id: attrM3u(ex, 'tvg-id'), category_id: pasta('live', grupo), direct_source: l });
    } else if (tipo === 'vod') {
      cat.vod.push({ num: ++num, name: nome, stream_type: 'movie', stream_id: idLivre(usados.vod, chave), stream_icon: logo,
        category_id: pasta('vod', grupo), container_extension: ext || 'mp4', direct_source: l });
    } else {
      const m = EP_M3U.exec(nome);
      const serie = (m ? m[1] : nome).replace(/[\s\-–:|]+$/, '').trim() || nome;
      const temporada = +(m?.[2] || m?.[4] || m?.[6] || 1);
      const episodio = +(m?.[3] || m?.[5] || m?.[7] || 0);
      const sk = `${chaveTitulo(serie)}|${grupo}`;
      let s = seriePorNome.get(sk);
      if (!s) {
        s = { num: ++num, name: serie, series_id: idLivre(usados.series, `serie|${sk}`), cover: logo, plot: '', category_id: pasta('series', grupo), _eps: [] };
        seriePorNome.set(sk, s);
        cat.series.push(s);
      }
      s._eps.push({ id: idLivre(usados.ep, chave), season: temporada, episode_num: episodio || s._eps.length + 1,
        title: nome, container_extension: ext || 'mp4', url: l });
    }
  };

  const reader = textStream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    rest += value;
    const lines = rest.split('\n');
    rest = lines.pop();
    for (const l of lines) linha(l.trim());
    if (aoProgresso && Date.now() - lastPaint > 400) {
      lastPaint = Date.now();
      aoProgresso(bytes);
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  if (rest.trim()) linha(rest.trim());

  const origens = Object.fromEntries(KINDS.map((k) => [k, [...pastas[k]].map(([nome, id]) => ({ category_id: id, category_name: nome, parent_id: 0 }))]));
  return { cat, cats: origens, epgUrl };
}

/** Baixa a lista M3U pelo Worker ou le o arquivo escolhido no computador. */
async function baixarM3u(arquivo) {
  let stream;
  if (arquivo) stream = arquivo.stream().pipeThrough(new TextDecoderStream());
  else {
    const res = await fetch('/api/admin/upstream-m3u', { headers: { authorization: 'Bearer ' + token } });
    if (!res.ok) {
      const motivo = res.status === 401 || res.status === 403 ? 'recusou o acesso' : `respondeu ${res.status}`;
      throw new Error(`O servidor da lista ${motivo}. Se a lista abre no seu navegador ou player, baixe o arquivo .m3u e use "Abrir arquivo .m3u".`);
    }
    stream = res.body.pipeThrough(new TextDecoderStream());
  }
  const r = await lerM3u(stream, (b) => prog.set(5 + Math.min(85, (b / 80e6) * 85), `Lendo a lista… ${(b / 1048576).toFixed(1)} MB`));
  if (!KINDS.some((k) => r.cat[k].length)) throw new Error('A lista veio vazia ou não é um arquivo M3U.');
  return r;
}

/* ---- publicacao no modo M3U: endereco de cada video e episodios das series */

const PARTES_URL = 8, PARTES_SERIE = 16;

/** Blob em linhas "id<TAB>valor", com \n no comeco: o Worker acha o id sem ler JSON. */
function blobLinhas(pares) {
  return '\n' + pares.map(([id, v]) => `${id}\t${v}`).join('\n') + '\n';
}

async function publicarM3u(built) {
  const partes = (n) => Array.from({ length: n }, () => []);
  const url = { live: partes(PARTES_URL), vod: partes(PARTES_URL), ep: partes(PARTES_URL) };
  for (const it of catalog.live) url.live[it.stream_id % PARTES_URL].push([it.stream_id, it.direct_source]);
  for (const it of catalog.vod) url.vod[it.stream_id % PARTES_URL].push([it.stream_id, it.direct_source]);

  const detalhes = partes(PARTES_SERIE);
  const pastaNome = new Map(built.series.cats.map((c) => [c.category_id, c.category_name]));
  const porId = new Map(catalog.series.map((s) => [s.series_id, s]));
  let eps = 0;
  for (const pub of built.series.all) {
    const s = porId.get(pub.series_id);
    if (!s) continue;
    const episodios = {};
    for (const e of [...s._eps].sort((a, b) => a.season - b.season || a.episode_num - b.episode_num)) {
      url.ep[e.id % PARTES_URL].push([e.id, e.url]);
      (episodios[e.season] ||= []).push({ id: String(e.id), episode_num: e.episode_num, title: e.title.replace(s.name, pub.name),
        container_extension: e.container_extension, season: e.season, info: {} });
      eps++;
    }
    const detalhe = {
      info: { name: pub.name, cover: pub.cover || '', plot: '', genre: pastaNome.get(pub.category_id) || '', category_id: pub.category_id },
      seasons: Object.keys(episodios).map((n) => ({ season_number: +n, name: `Temporada ${n}`, episode_count: episodios[n].length })),
      episodes: episodios,
    };
    detalhes[pub.series_id % PARTES_SERIE].push([pub.series_id, JSON.stringify(detalhe)]);
  }

  for (const k of ['live', 'vod', 'ep']) {
    for (let i = 0; i < PARTES_URL; i++) await putBlob(`u:${k}:${i}`, blobLinhas(url[k][i]));
  }
  for (let i = 0; i < PARTES_SERIE; i++) await putBlob(`si:${i}`, blobLinhas(detalhes[i]));
  prog.log(`Endereços dos vídeos guardados (${eps.toLocaleString('pt-BR')} episódios).`);
}

/** Episodios no M3U publicado, com o nome e a pasta que voce deu a serie. */
async function episodiosNoM3u(built, writer, base, pu, pp) {
  const pastaNome = new Map(built.series.cats.map((c) => [c.category_id, c.category_name]));
  const porId = new Map(catalog.series.map((s) => [s.series_id, s]));
  let n = 0;
  for (const pub of built.series.all) {
    const s = porId.get(pub.series_id);
    if (!s) continue;
    for (const e of s._eps) {
      const nome = e.title.replace(s.name, pub.name);
      await writer.add(`#EXTINF:-1 tvg-name="${nome}" tvg-logo="${pub.cover || ''}" group-title="${pastaNome.get(pub.category_id) || ''}",${nome}\n`
        + `${base}/series/${pu}/${pp}/${e.id}.${e.container_extension}\n`);
      n++;
    }
  }
  return n;
}

/* ------------------------------------------------- troca de provedor */

/**
 * As suas edicoes ficam presas ao numero (id) de cada item no provedor. Outro
 * provedor numera tudo diferente, entao guardamos uma "foto" do catalogo
 * (id, nome e pasta originais) e, quando o provedor muda, levamos cada edicao
 * para o item de mesmo nome no provedor novo.
 */
const fotoDe = (cat, cats) => ({
  v: 1,
  at: Date.now(),
  host: info?.upstreamHost || '',
  items: Object.fromEntries(KINDS.map((k) => [k, (cat[k] || []).map((it) => [idOf(k, it), it.name || it.title || '', String(it.category_id ?? '')])])),
  cats: Object.fromEntries(KINDS.map((k) => [k, (cats[k] || []).map((c) => [String(c.category_id), c.category_name || ''])])),
});

async function salvarFoto(cat, cats) {
  if (!KINDS.some((k) => cat[k]?.length)) return;
  await api('/snap', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(fotoDe(cat, cats)) });
  await idbSet('snapAt', Date.now());
}

/** Sem catalogo guardado neste navegador: monta a foto com a lista publicada (nomes ja editados). */
async function fotoDaListaPublicada() {
  const q = `username=${encodeURIComponent(info.playlistUser)}&password=${encodeURIComponent(info.playlistPass)}`;
  const get = async (action) => {
    const r = await fetch(`/player_api.php?${q}&action=${action}`);
    const d = r.ok ? await r.json() : [];
    return Array.isArray(d) ? d : [];
  };
  const cat = {}, cats = {};
  for (const k of KINDS) {
    cats[k] = await get(UPSTREAM[k].cats);
    cat[k] = await get(UPSTREAM[k].items);
  }
  return fotoDe(cat, cats);
}

/** Titulo sem acento, qualidade, idioma e pontuacao, para comparar entre provedores. */
function chaveTitulo(nome, semAno) {
  let s = String(nome || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\b(dublado|legendado|dub|leg|dual\s*audio|nacional)\b/g, ' ')
    .replace(/&/g, ' e ').replace(/\+/g, ' plus ').replace(QUALIDADE, ' ');
  if (semAno) s = s.replace(/\(?\b(19|20)\d{2}\b\)?/g, ' ');
  s = s.replace(/[^a-z0-9]+/g, ' ').replace(/\b0+(\d)/g, '$1').trim();
  return s;
}

/** Chaves do mais exigente para o mais solto; o primeiro nivel que casar vale. */
function chavesDe(k, nome) {
  const exata = String(nome || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const chaves = k === 'live'
    ? [exata, chaveCanal(nome), chaveCanalSolta(nome), chaveCanalSolta(nome).replace(/1$/, ''), chaveCanalSolta(nome, true)]
    : [exata, chaveTitulo(nome), chaveTitulo(nome, true)];
  // nome so com letras nao latinas (grego, persa...) fica vazio: compara o nome cru
  return chaves.map((ch) => ch || String(nome || '').trim().toLowerCase());
}

/** Nomes que cada provedor escreve de um jeito: "TC Pipoca" = "Telecine Pipoca". */
const APELIDOS = [
  [/^tc /, 'telecine '], [/^h2$/, 'history 2'], [/\bbrazil\b/g, 'brasil'], [/^premiere 1$/, 'premiere clubes'],
  [/^premiere$/, 'premiere clubes'], [/^investigation discovery$/, 'id'], [/^universal channel$/, 'universal tv'],
  [/^usa network$/, 'usa'], [/^life time$/, 'lifetime'], [/^espn 1$/, 'espn'], [/^sportv 1$/, 'sportv'],
  [/^id$/, 'discovery id'], [/^investigation discovery$/, 'discovery id'], [/^universal premium$/, 'universal premiere'],
];

/**
 * Canal sem prefixo, apelido e espacos: "[24H] Bob Esponja", "TV Novo Tempo",
 * "GLOBO NEWS" e "GloboNews" viram a mesma chave.
 */
function chaveCanalSolta(nome, maisSolta) {
  let s = chaveCanal(String(nome || '').replace(/&/g, ' e ').replace(/^\s*\[\s*24\s*h?\s*\]\s*|^\s*24h\s+/i, ''));
  for (const [de, para] of APELIDOS) s = s.replace(de, para);
  s = s.replace(/^(tv|canal|rede)\s+(?=\S)/, '');
  // ultimo nivel: sem artigo, sem "e" e sem o numero da parte ("Os Cavaleiros do Zodiaco" = "Cavaleiros do Zodiaco 1")
  // e sem "Globo" na frente da afiliada ("Globo ES TV Gazeta Sul" = "ES TV Gazeta Sul")
  if (maisSolta) s = s.replace(/^globo\s+(?=\S+\s)/, '').replace(/\b(os|as|o|a|the|e)\b/g, ' ').replace(/\s+\d+$/, '');
  return s.replace(/\s+/g, '');
}

/** "ESPN FHD²" -> { q: 'fhd', n: 2 }; sem marca, versao 1. */
function qualidadeDe(nome) {
  const m = [...String(nome || '').matchAll(/\b(fhd|full\s*hd|uhd|4k|hd|sd|h\.?265|hevc)\b\s*([¹²³]|\b[23]\b)?/gi)].pop();
  if (!m) return { q: '', n: 1 };
  const q = m[1].toLowerCase().replace(/full\s*hd/, 'fhd').replace(/h\.?265|hevc/, 'h265').replace('4k', 'uhd');
  return { q, n: { '²': 2, '³': 3, 2: 2, 3: 3 }[m[2]] || 1 };
}

/** Pasta de canal de fora ou legendado: so casa se nao houver a versao brasileira. */
const DE_FORA = /portugal|estados unidos|united states|canada|espanha|italia|latinos|paraguai|uruguay|fran[cç]a|eleven|legendad|^\s*(lat|usl|ca|es|pt|it|cine y serie)\b|^\s*\[(ca|pt|es)\]|\bleg\b/i;
const ADULTO = /adult|xxx|\+\s*18|onlyfans|privacy|brasileirinhas|hentai|club do desejo|er[oó]tic/i;

/** "Filmes - Ação", "Filmes | Ação" e "Ação" viram "acao". */
function chavePasta(nome) {
  return String(nome || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9+]+/g, ' ').replace(/\b(filmes?|series?|canais|canal|24|horas?|24h)\b/g, ' ')
    .trim().split(/\s+/).map((w) => w.replace(/ais$/, 'al').replace(/oes$/, 'ao').replace(/s$/, '')).join(' ');
}

/** Quantos itens da foto continuam no catalogo novo com o mesmo id e o mesmo nome. */
function mesmoProvedor(foto) {
  let total = 0, iguais = 0, novos = 0;
  for (const k of KINDS) {
    novos += catalog[k].length;
    const atual = new Map(catalog[k].map((it) => [idOf(k, it), chaveTitulo(it.name || it.title)]));
    for (const [id, nome] of foto.items[k] || []) {
      total++;
      if (atual.get(id) === chaveTitulo(nome)) iguais++;
    }
  }
  // compara com a menor das duas listas: lista que so encolheu continua sendo a mesma
  return !total || iguais / Math.max(1, Math.min(total, novos)) >= 0.5;
}

/**
 * Leva as edicoes da foto antiga para o catalogo novo (ja carregado em `catalog`).
 * Devolve um resumo por tipo e os itens editados que nao acharam par.
 */
function migrarProvedor(foto) {
  const resumo = {};
  for (const k of KINDS) {
    const velhos = foto.items[k] || [];
    const novos = catalog[k];
    const velhoItems = state.items[k];
    const novoItems = {};

    // indice do catalogo novo, um mapa por nivel de chave
    const niveis = chavesDe(k, '').length;
    const indice = Array.from({ length: niveis }, () => new Map());
    for (const it of novos) {
      chavesDe(k, it.name || it.title).forEach((ch, n) => {
        if (!ch) return;
        if (!indice[n].has(ch)) indice[n].set(ch, []);
        indice[n].get(ch).push(idOf(k, it));
      });
    }

    const nomePastaNova = new Map(origCats[k].map((c) => [String(c.category_id), c.category_name || '']));
    const novoPorId = new Map(novos.map((it) => [idOf(k, it), it]));
    const nomeNovo = (nid) => { const it = novoPorId.get(nid); return it.name || it.title || ''; };
    const pastaDoNovo = (nid) => nomePastaNova.get(String(novoPorId.get(nid).category_id ?? '')) || '';

    // Canal: mesma qualidade (HD com HD, FHD com FHD) e a versao brasileira antes da de fora.
    const nota = (nomeVelho, nid) => {
      if (k !== 'live') return 0;
      const a = qualidadeDe(nomeVelho), b = qualidadeDe(nomeNovo(nid));
      return (a.q === b.q ? 4 : 0) + (a.n === b.n ? 2 : 0) - (DE_FORA.test(pastaDoNovo(nid)) || DE_FORA.test(nomeNovo(nid)) ? 10 : 0);
    };

    const pastaVelhaNome = new Map((foto.cats[k] || []).map(([cid, nome]) => [cid, nome]));
    const catVelha = new Map(velhos.map(([id, , cat]) => [id, cat]));
    const usados = new Set();
    const par = new Map(); // id velho -> id novo
    for (let n = 0; n < niveis; n++) {
      // todos os pares possiveis deste nivel, do melhor para o pior: FHD pega FHD
      // antes de o UHD antigo (sem UHD no provedor novo) ficar com ele
      const pares = [];
      const candsDe = new Map();
      velhos.forEach(([id, nome], ordem) => {
        if (par.has(id)) return;
        const ch = chavesDe(k, nome)[n];
        let cands = ch && indice[n].get(ch);
        if (!cands) return;
        // canal brasileiro nunca vira um canal de fora (Portugal, EUA, legendado...)
        if (k === 'live' && !DE_FORA.test(nome) && !DE_FORA.test(pastaVelhaNome.get(catVelha.get(id)) || '')) {
          cands = cands.filter((c) => !DE_FORA.test(pastaDoNovo(c)) && !DE_FORA.test(nomeNovo(c)));
        }
        if (!cands.length) return;
        candsDe.set(id, { nome, cands });
        for (const c of cands) pares.push({ id, c, nota: nota(nome, c), ordem });
      });
      pares.sort((a, b) => b.nota - a.nota || a.ordem - b.ordem);
      for (const p of pares) {
        if (par.has(p.id) || usados.has(p.c)) continue;
        usados.add(p.c);
        par.set(p.id, p.c);
      }
      // canal sem versao livre fica com a mais parecida (versoes a mais do canal ficam com o canal)
      if (k === 'live') for (const [id, { nome, cands }] of candsDe) {
        if (!par.has(id)) par.set(id, cands.reduce((a, b) => (nota(nome, b) > nota(nome, a) ? b : a)));
      }
    }

    let levados = 0;
    const perdidos = [];
    for (const [id, nome, catOrig] of velhos) {
      const o = { ...(velhoItems[id] || {}) };
      // a pasta original do provedor antigo nao existe no novo: fica explicita
      if (!o.c && catById(k, catOrig)) o.c = catOrig;
      const alvo = par.get(id);
      if (!alvo) {
        if (velhoItems[id]) perdidos.push(velhoItems[id].n || nome);
        continue;
      }
      levados++;
      if (novoItems[alvo]) continue; // outra versao do mesmo canal ja chegou
      // nome trocado que leva a qualidade ("BANDNEWS TV FHD"): fica com a da versao nova
      if (k === 'live' && o.n && separarQualidade(o.n).q && qualidadeDe(o.n).q !== qualidadeDe(nomeNovo(alvo)).q) {
        const q = separarQualidade(nomeNovo(alvo)).q;
        o.n = q ? `${separarQualidade(o.n).base} ${q}` : separarQualidade(o.n).base;
      }
      if (Object.keys(o).length) novoItems[alvo] = o;
    }

    // Versao que so o provedor novo tem (H265, 4K...) de um canal que achou par: segue o canal.
    if (k === 'live') {
      const irmao = new Map();
      for (const nid of usados) {
        const o = novoItems[nid];
        const ch = chaveCanal(nomeNovo(nid));
        if (o?.c && !irmao.has(ch)) irmao.set(ch, o);
      }
      for (const it of novos) {
        const id = idOf(k, it);
        if (novoItems[id] || usados.has(id)) continue;
        const o = irmao.get(chaveCanal(it.name));
        if (!o || DE_FORA.test(pastaDoNovo(id)) || DE_FORA.test(it.name)) continue;
        const extra = { c: o.c };
        if (o.h) extra.h = 1;
        if (o.n) extra.n = `${separarQualidade(o.n).base} ${separarQualidade(it.name).q}`.trim();
        novoItems[id] = extra;
        usados.add(id);
      }
    }

    // Itens que so o provedor novo tem: a pasta vem da categoria deles no provedor.
    const pastaAdulta = catsOf(k).find((c) => c.hidden && ADULTO.test(c.name))
      || catsOf(k).find((c) => ADULTO.test(c.name))
      || catsOf(k).find((c) => c.hidden && /ocult/i.test(c.name));
    const visivel = (cid) => !!catById(k, cid) && !catById(k, cid).hidden;
    // 1) adulto vai para a pasta adulta (oculta), nunca para uma pasta visivel
    if (pastaAdulta) for (const [nid, o] of Object.entries(novoItems)) {
      if (ADULTO.test(pastaDoNovo(nid)) && visivel(o.c)) o.c = pastaAdulta.id;
    }
    // 2) categoria com o mesmo nome de uma pasta sua; 3) voto firme dos itens que acharam par
    const porNome = new Map();
    for (const c of catsOf(k)) if (c.id !== UNCAT && chavePasta(c.name) && !porNome.has(chavePasta(c.name))) porNome.set(chavePasta(c.name), c.id);
    // o voto leva a pasta e o oculto juntos: "24 horas" oculto nao vira "24 horas" visivel
    const votos = new Map();
    for (const [nid, o] of Object.entries(novoItems)) {
      if (!o.c || o.c === UNCAT || !novoPorId.has(nid)) continue;
      const orig = String(novoPorId.get(nid).category_id ?? '');
      const voto = `${o.c}|${o.h ? 1 : ''}`;
      if (!votos.has(orig)) votos.set(orig, new Map());
      votos.get(orig).set(voto, (votos.get(orig).get(voto) || 0) + 1);
    }
    // pasta sua cujo nome aparece inteiro no da categoria nova ("Lançamentos" em "Lançamentos 2025")
    const contida = (nome) => {
      const ws = new Set(chavePasta(nome).split(' '));
      const achou = [...porNome].filter(([ch]) => ch && ch.split(' ').every((w) => ws.has(w)));
      return achou.length === 1 ? achou[0][1] : null;
    };
    const destino = new Map();
    for (const c of origCats[k]) {
      const cid = String(c.category_id);
      let dest = null;
      const v = [...(votos.get(cid) || [])].sort((a, b) => b[1] - a[1]);
      const total = v.reduce((s, [, n]) => s + n, 0);
      if (ADULTO.test(c.category_name)) dest = pastaAdulta ? { c: pastaAdulta.id } : null;
      else if (porNome.has(chavePasta(c.category_name))) dest = { c: porNome.get(chavePasta(c.category_name)) };
      else if (total >= 3 && v[0][1] / total >= 0.6) {
        const [pc, h] = v[0][0].split('|');
        dest = h ? { c: pc, h: 1 } : { c: pc };
      } else if (contida(c.category_name)) dest = { c: contida(c.category_name) };
      destino.set(cid, dest);
    }
    let novosSoltos = 0;
    for (const it of novos) {
      const id = idOf(k, it);
      if (novoItems[id] || usados.has(id)) continue;
      const dest = destino.get(String(it.category_id ?? ''));
      novoItems[id] = dest ? { ...dest } : { c: UNCAT };
      if (!dest) novosSoltos++;
    }
    // Ao Vivo e a lista que voce montou na TV: canal sem par fica em "Sem pasta" oculta.
    if (novosSoltos && !catById(k, UNCAT)) state.cats[k].push({ id: UNCAT, name: 'Sem pasta', hidden: k === 'live' });

    state.items[k] = novoItems;
    resumo[k] = { antes: velhos.length, levados, perdidos, novosSoltos };
  }
  dirty = true;
  invalidateOrder();
  grupoCache = null;
  return resumo;
}

function relatarMigracao(resumo) {
  prog.log('');
  prog.log('PROVEDOR NOVO: as suas edições foram levadas pelo nome dos itens.');
  for (const k of KINDS) {
    const r = resumo[k];
    prog.log(`${LABEL[k]}: ${r.levados.toLocaleString('pt-BR')} de ${r.antes.toLocaleString('pt-BR')} itens acharam par.`
      + (r.novosSoltos ? ` ${r.novosSoltos.toLocaleString('pt-BR')} itens novos foram para "Sem pasta".` : ''));
    if (r.perdidos.length) {
      prog.log(`  Editados sem par (${r.perdidos.length}):`);
      for (const n of r.perdidos.slice(0, 60)) prog.log('   · ' + n);
      if (r.perdidos.length > 60) prog.log(`   … e mais ${r.perdidos.length - 60}.`);
    }
  }
}

/**
 * Item novo numa pasta do provedor que nao e uma das suas pastas: vai para a
 * pasta onde estao os outros itens daquela pasta do provedor (a mais comum).
 * Sem isso, todo canal ou filme novo cairia em "Sem pasta".
 */
function encaixarNovos() {
  let n = 0;
  for (const k of KINDS) {
    const votos = new Map();
    for (const it of catalog[k]) {
      const c = ov(k, idOf(k, it))?.c;
      if (!c || c === UNCAT || !catById(k, c)) continue;
      const orig = String(it.category_id ?? '');
      if (!votos.has(orig)) votos.set(orig, new Map());
      const v = votos.get(orig);
      v.set(c, (v.get(c) || 0) + 1);
    }
    // So com voto firme: poucos titulos repetidos nao arrastam uma categoria inteira.
    const destino = new Map();
    const nomePasta = new Map(origCats[k].map((c) => [String(c.category_id), c.category_name || '']));
    for (const [orig, v] of votos) {
      const ord = [...v].sort((a, b) => b[1] - a[1]);
      const total = ord.reduce((s, [, x]) => s + x, 0);
      const [dest, x] = ord[0];
      if (total < 3 || x / total < 0.6) continue;
      // adulto nunca entra numa pasta visivel
      if (ADULTO.test(nomePasta.get(orig) || '') && !catById(k, dest)?.hidden) continue;
      destino.set(orig, dest);
    }
    for (const it of catalog[k]) {
      const id = idOf(k, it);
      const orig = String(it.category_id ?? '');
      if (ov(k, id) || catById(k, orig) || !destino.has(orig)) continue;
      patch(k, id, { c: destino.get(orig) });
      n++;
    }
  }
  return n;
}

async function sync(arquivo) {
  prog.open(arquivo ? 'Lendo o arquivo da lista' : 'Sincronizando com o provedor');
  try {
    // Foto do catalogo atual, antes de trocar: serve se o provedor tiver mudado.
    let foto = KINDS.some((k) => catalog[k].length) ? fotoDe(catalog, origCats) : await apiJson('/snap').catch(() => null);

    let step = 0;
    let novoCat = {}, novasPastas = {}, epgUrl = '';
    const baixar = async (action) => {
      const d = await apiJson(`/upstream?action=${action}`);
      if (!Array.isArray(d)) throw new Error('O provedor não mandou a lista. Ele pode estar fora do ar ou com a senha errada.');
      return d;
    };
    if (modoM3u() || arquivo) {
      ({ cat: novoCat, cats: novasPastas, epgUrl } = await baixarM3u(arquivo));
      for (const k of KINDS) prog.log(`${LABEL[k]}: ${novoCat[k].length.toLocaleString('pt-BR')} itens em ${novasPastas[k].length} pastas`);
    } else for (const k of KINDS) {
      prog.set((step / 6) * 100, `Baixando pastas de ${LABEL[k]}…`);
      novasPastas[k] = await baixar(UPSTREAM[k].cats);
      step++;
      prog.set((step / 6) * 100, `Baixando itens de ${LABEL[k]}…`);
      novoCat[k] = await baixar(UPSTREAM[k].items);
      step++;
      prog.log(`${LABEL[k]}: ${novoCat[k].length.toLocaleString('pt-BR')} itens em ${novasPastas[k].length} pastas`);
    }
    // so troca depois de tudo baixado: se o provedor falhar no meio, nada se perde
    for (const k of KINDS) { catalog[k] = novoCat[k]; origCats[k] = novasPastas[k]; }
    state.opts.epgUrl = epgUrl || null;

    const temEdicao = KINDS.some((k) => Object.keys(state.items[k]).length || state.cats[k].length);
    if (!foto && temEdicao) foto = await fotoDaListaPublicada().catch(() => null);
    if (foto && temEdicao && !mesmoProvedor(foto)) {
      prog.set(97, 'Provedor novo: levando as suas edições…');
      relatarMigracao(migrarProvedor(foto));
    }

    for (const k of KINDS) seedCats(k);
    const encaixados = encaixarNovos();
    if (encaixados) prog.log(`${encaixados.toLocaleString('pt-BR')} itens novos foram para a pasta dos outros do mesmo grupo.`);
    dirty = true;
    invalidateOrder();
    avisarUnificacao(unificarCanais());

    await idbSet('catalog', catalog);
    await idbSet('origCats', origCats);
    await idbSet('syncedAt', Date.now());
    await idbSet('fonte', info.upstreamHost);
    await saveState().catch(() => {});
    await salvarFoto(catalog, origCats).catch((e) => prog.log('Aviso: não consegui guardar a foto do catálogo (' + e.message + ').'));

    prog.done('Catálogo atualizado. Agora edite e clique em Publicar.');
    renderTabs(); renderCats(); renderList(); showSync(Date.now());
  } catch (e) {
    prog.log('ERRO: ' + e.message);
    prog.done('Falhou. Veja o erro acima.');
  }
}

function avisarUnificacao(n) {
  if (n) toast(`${n} versão(ões) de canais ajustada(s) para ficar junto com o canal. Clique em Publicar para valer na TV.`, 7000);
}

function showSync(ts) {
  $('#sync-info').textContent = ts ? 'Sincronizado ' + new Date(ts).toLocaleString('pt-BR') : 'Nunca sincronizado';
}

/* --------------------------------------------------------------- publicar */

/** Monta a lista final de um tipo, ja com nomes e pastas que voce definiu. */
function buildPublished(k) {
  const visibleCats = catsOf(k).filter((c) => !c.hidden);
  const catIds = new Set(visibleCats.map((c) => c.id));
  const cats = visibleCats.map((c) => ({ category_id: c.id, category_name: c.name, parent_id: 0 }));

  const byCat = new Map(visibleCats.map((c) => [c.id, []]));
  const all = [];
  const names = {};
  let num = 1;

  // a mesma ordem que voce ve no editor: pasta por pasta, item por item
  for (const idx of sortedIndices(k)) {
    const it = catalog[k][idx];
    const id = idOf(k, it);
    const o = ov(k, id);
    if (o && o.h) continue;
    const cat = effCat(k, it);
    if (!catIds.has(cat)) continue;

    const name = effName(k, it);
    if (o && o.n) names[id] = name;

    const out = { ...it, num: num++, name, category_id: cat, category_ids: [Number(cat)] };
    if (k !== 'series') out.direct_source = '';
    else delete out._eps;
    if ('title' in out) out.title = name;
    all.push(out);
    byCat.get(cat).push(out);
  }
  return { cats, all, byCat, names };
}

function m3uLine(base, pu, pp, k, it, groupName) {
  const id = k === 'series' ? it.series_id : it.stream_id;
  const logo = it.stream_icon || it.cover || '';
  const tvg = it.epg_channel_id || '';
  const url = k === 'live'
    ? `${base}/live/${pu}/${pp}/${id}.ts`
    : `${base}/movie/${pu}/${pp}/${id}.${it.container_extension || 'mp4'}`;
  return `#EXTINF:-1 tvg-id="${tvg}" tvg-name="${it.name}" tvg-logo="${logo}" group-title="${groupName}",${it.name}\n${url}\n`;
}

/** Envia os pedacos do M3U conforme eles enchem, para nao guardar 100 MB na memoria. */
function chunkWriter(onChunk) {
  let buf = '', size = 0, index = 0;
  return {
    async add(text) {
      buf += text;
      size += text.length;
      if (size >= CHUNK_BYTES) { await this.flush(); }
    },
    async flush() {
      if (!buf) return;
      await onChunk(index++, buf);
      buf = ''; size = 0;
    },
    get count() { return index; },
  };
}

const EP_RE = /^(.*?)[\s\-–]*S(\d{1,3})\s?E(\d{1,4})\b/i;

async function publish() {
  const includeSeries = state.opts.m3uSeries;
  prog.open('Publicando a sua lista');
  try {
    const base = info.base, pu = encodeURIComponent(info.playlistUser), pp = encodeURIComponent(info.playlistPass);

    prog.set(2, 'Limpando a publicação anterior…');
    for (const p of ['cat:', 'st:', 'm3u:', 'names:', 'u:', 'si:']) {
      await api(`/pub?prefix=${encodeURIComponent(p)}`, { method: 'DELETE' });
    }

    const built = {};
    let pct = 6;
    for (const k of KINDS) {
      prog.set(pct, `Preparando ${LABEL[k]}…`);
      const b = buildPublished(k);
      built[k] = b;

      await putBlob(`cat:${k}`, JSON.stringify(b.cats));
      await putBlob(`st:${k}`, JSON.stringify(b.all));
      for (const [cid, list] of b.byCat) await putBlob(`st:${k}:${cid}`, JSON.stringify(list));
      if (Object.keys(b.names).length) await putBlob(`names:${k}`, JSON.stringify(b.names));

      prog.log(`${LABEL[k]}: ${b.all.length.toLocaleString('pt-BR')} itens em ${b.cats.length} pastas`);
      pct += 12;
    }

    if (modoM3u()) {
      prog.set(42, 'Guardando o endereço de cada vídeo…');
      await publicarM3u(built);
    }

    // ---- M3U -------------------------------------------------------------
    prog.set(46, 'Gerando o arquivo M3U…');
    const writer = chunkWriter((i, body) => putBlob(`m3u:${i}`, body));
    await writer.add('#EXTM3U\n');

    if (!includeSeries || modoM3u()) {
      for (const k of ['live', 'vod']) {
        const catName = new Map(built[k].cats.map((c) => [c.category_id, c.category_name]));
        for (const it of built[k].all) await writer.add(m3uLine(base, pu, pp, k, it, catName.get(it.category_id) || ''));
      }
      if (includeSeries) prog.log(`M3U: ${(await episodiosNoM3u(built, writer, base, pu, pp)).toLocaleString('pt-BR')} episódios de série`);
      await writer.flush();
      if (!includeSeries) prog.log(`M3U: ao vivo + filmes (sem episódios de série)`);
    } else {
      await buildFullM3u(built, writer, base, pu, pp);
    }

    const meta = {
      generatedAt: new Date().toISOString(),
      m3uChunks: writer.count,
      counts: Object.fromEntries(KINDS.map((k) => [k, built[k].all.length])),
      m3uSeries: includeSeries,
      epgUrl: (modoM3u() && state.opts.epgUrl) || undefined,
    };
    await putBlob('meta', JSON.stringify(meta));

    prog.set(96, 'Salvando as suas edições…');
    await saveState();

    prog.done('Publicado. O link já está atualizado no seu player.');
    prog.log('Dica: no player, force um "atualizar lista" para ver as mudanças.');
    info.meta = meta;
  } catch (e) {
    prog.log('ERRO: ' + e.message);
    prog.done('Falhou. Veja o erro acima.');
  }
}

const putBlob = (key, body) => api(`/pub?key=${encodeURIComponent(key)}`, { method: 'PUT', body });

/**
 * M3U completo: le o M3U do provedor em streaming e reescreve cada entrada.
 * Os episodios de serie sao reagrupados pela pasta que voce deu a serie,
 * casando o nome "Serie S01E01" com o nome da serie.
 */
async function buildFullM3u(built, writer, base, pu, pp) {
  prog.set(50, 'Baixando o M3U do provedor (pode levar alguns minutos)…');

  // indices para decidir o que fazer com cada linha
  const liveById = new Map(built.live.all.map((x) => [String(x.stream_id), x]));
  const vodById = new Map(built.vod.all.map((x) => [String(x.stream_id), x]));
  const liveCat = new Map(built.live.cats.map((c) => [c.category_id, c.category_name]));
  const vodCat = new Map(built.vod.cats.map((c) => [c.category_id, c.category_name]));
  const serCat = new Map(built.series.cats.map((c) => [c.category_id, c.category_name]));

  // nome original da serie -> serie publicada
  const serByName = new Map();
  for (const s of catalog.series) {
    const key = String(s.name || '').trim().toLowerCase();
    if (key && !serByName.has(key)) serByName.set(key, String(s.series_id));
  }
  const pubSeries = new Map(built.series.all.map((x) => [String(x.series_id), x]));

  const res = await api('/upstream-m3u');
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();

  let rest = '', extinf = null, bytes = 0, lastPaint = 0;
  let kept = 0, skipped = 0, eps = 0, unmatched = 0;

  const handle = async (line) => {
    if (line.startsWith('#EXTINF')) { extinf = line; return; }
    if (!line || line.startsWith('#') || !extinf) return;

    const ex = extinf; extinf = null;
    const xid = (ex.match(/xui-id="(\d+)"/) || [])[1];
    const path = (line.match(/^https?:\/\/[^/]+(\/.*)$/) || [])[1];
    if (!path) return;
    const url = base + path;

    // canal ao vivo ou filme: usamos o que voce editou
    if (xid && liveById.has(xid)) {
      const it = liveById.get(xid);
      await writer.add(rewrite(ex, it.name, liveCat.get(it.category_id) || '') + url + '\n');
      kept++; return;
    }
    if (xid && vodById.has(xid)) {
      const it = vodById.get(xid);
      await writer.add(rewrite(ex, it.name, vodCat.get(it.category_id) || '') + url + '\n');
      kept++; return;
    }

    // episodio de serie: herda nome e pasta da serie
    const tvgName = (ex.match(/tvg-name="([^"]*)"/) || [])[1] || (ex.split(',').pop() || '');
    const m = EP_RE.exec(tvgName);
    if (!m) { unmatched++; return; }
    const sid = serByName.get(m[1].trim().toLowerCase());
    const s = sid && pubSeries.get(sid);
    if (!s) { skipped++; return; }  // serie oculta ou pasta oculta

    const epName = tvgName.replace(m[1].trim(), s.name).trim();
    await writer.add(rewrite(ex, epName, serCat.get(s.category_id) || '') + url + '\n');
    eps++;
  };

  const rewrite = (ex, name, group) => {
    let out = ex.replace(/tvg-name="[^"]*"/, `tvg-name="${name}"`)
                .replace(/group-title="[^"]*"/, `group-title="${group}"`);
    // o titulo exibido vem depois da ultima aspa dos atributos
    const q = out.lastIndexOf('"');
    const comma = out.indexOf(',', q < 0 ? 0 : q);
    if (comma >= 0) out = out.slice(0, comma + 1) + name;
    return out + '\n';
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    rest += value;
    const lines = rest.split('\n');
    rest = lines.pop();
    for (const l of lines) await handle(l.trim());
    const now = Date.now();
    if (now - lastPaint > 400) {
      lastPaint = now;
      prog.set(50 + Math.min(44, (bytes / 120e6) * 44), `Processando M3U… ${(bytes / 1048576).toFixed(0)} MB`);
      await new Promise((r) => setTimeout(r, 0));  // deixa a tela respirar
    }
  }
  if (rest.trim()) await handle(rest.trim());
  await writer.flush();

  prog.log(`M3U completo: ${kept.toLocaleString('pt-BR')} canais/filmes + ${eps.toLocaleString('pt-BR')} episódios`);
  if (skipped) prog.log(`${skipped.toLocaleString('pt-BR')} episódios pulados (série ou pasta oculta)`);
  if (unmatched) prog.log(`${unmatched.toLocaleString('pt-BR')} entradas sem padrão SxxExx foram ignoradas`);
}

/* ------------------------------------------------------------------ link */

function showLink() {
  const b = info.base, u = encodeURIComponent(info.playlistUser), p = encodeURIComponent(info.playlistPass);
  const m3u = `${b}/get.php?username=${u}&password=${p}&type=m3u_plus&output=mpegts`;
  const meta = info.meta;
  modal(
    `<h2>🔗 O seu link</h2>
     <label>Modo Xtream (recomendado — séries com temporadas)</label>
     <div class="link-box">Servidor: ${b}<br>Usuário: ${escapeHtml(info.playlistUser)}<br>Senha: ${escapeHtml(info.playlistPass)}</div>
     <label>Modo M3U (lista única)</label>
     <div class="link-box">${escapeHtml(m3u)}</div>
     <label>EPG / Guia de programação</label>
     <div class="link-box">${b}/xmltv.php?username=${u}&amp;password=${p}</div>
     <label class="chk" style="margin-top:16px">
       <input type="checkbox" id="opt-series" ${state.opts.m3uSeries ? 'checked' : ''}>
       Incluir episódios de série no M3U
     </label>
     <p class="muted" style="font-size:12px;margin-top:6px">
       Deixe desligado se você usa o modo Xtream. Ligado, a publicação processa mais de 100 MB
       e demora vários minutos — só vale a pena se o seu player não suporta Xtream.
     </p>
     <p class="muted" style="font-size:12px;margin-top:14px">
       ${meta ? `Última publicação: ${new Date(meta.generatedAt).toLocaleString('pt-BR')} · ` +
         KINDS.map((k) => `${LABEL[k]}: ${meta.counts[k].toLocaleString('pt-BR')}`).join(' · ')
         : '<strong>Você ainda não publicou.</strong> Clique em Publicar para o link começar a funcionar.'}
     </p>
     <div class="modal-actions">
       <button id="copy-m3u" class="ghost">Copiar link M3U</button>
       <button data-close class="primary">Fechar</button>
     </div>`,
    (box) => {
      box.querySelector('#copy-m3u').addEventListener('click', () => {
        navigator.clipboard.writeText(m3u).then(() => toast('Link copiado'));
      });
      box.querySelector('#opt-series').addEventListener('change', (e) => {
        state.opts.m3uSeries = e.target.checked;
        dirty = true;
      });
    }
  );
}

/* ----------------------------------------------------------- estado remoto */

async function saveState() {
  await api('/state', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(state),
  });
  dirty = false;
}

async function loadAll() {
  info = await apiJson('/info');
  $('#btn-m3u-file').hidden = !modoM3u();

  const saved = await apiJson('/state').catch(() => null);
  state = saved && saved.cats ? saved : newState();
  if (!state.items) state.items = { live: {}, vod: {}, series: {} };
  if (!state.opts) state.opts = { m3uSeries: false };
  for (const k of KINDS) { state.cats[k] ||= []; state.items[k] ||= {}; }

  // Catalogo guardado neste navegador, mas de outro provedor: nao serve mais. A
  // troca usa a foto do servidor (/snap) para levar as suas edicoes.
  let cached = await idbGet('catalog');
  if (cached && (await idbGet('fonte')) !== info.upstreamHost) {
    cached = null;
    toast('O provedor mudou. Clique em ↻ Sincronizar para levar as suas edições para ele.', 9000);
  }
  if (cached) {
    catalog = cached;
    origCats = (await idbGet('origCats')) || origCats;
    const syncedAt = await idbGet('syncedAt');
    showSync(syncedAt);
    // Garante a foto do catalogo no servidor, para uma futura troca de provedor.
    if (((await idbGet('snapAt')) || 0) < (syncedAt || 1)) salvarFoto(catalog, origCats).catch(() => {});
  } else {
    showSync(null);
  }
  for (const k of KINDS) seedCats(k);
  invalidateOrder();
  avisarUnificacao(unificarCanais());

  aplicarSelMode();
  renderTabs(); renderCats(); renderList();
  if (!cached && !KINDS.some((k) => Object.keys(state.items[k]).length)) toast('Clique em ↻ Sincronizar para baixar a sua lista', 5000);
}

/* ---------------------------------------------------------------- eventos */

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#login-error');
  err.hidden = true;
  try {
    const res = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: $('#login-pass').value }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'Falha no login');
    token = data.token;
    localStorage.setItem('iptv_token', token);
    start();
  } catch (e2) {
    err.textContent = e2.message;
    err.hidden = false;
  }
});

function logout() {
  localStorage.removeItem('iptv_token');
  token = '';
  $('#app').hidden = true;
  $('#login').hidden = false;
}

async function start() {
  $('#login').hidden = true;
  $('#app').hidden = false;
  try {
    await loadAll();
  } catch (e) {
    toast('Erro ao carregar: ' + e.message, 5000);
  }
}

$('#tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  kind = b.dataset.kind;
  curCat = 'all';
  clearSel();
  clearCatSel();
  seedCats(kind);
  renderTabs(); renderCats(); renderList();
});

$('#btn-sync').addEventListener('click', () => {
  if (catalog.live.length && !confirm('Rebaixar o catálogo do provedor? As suas edições são mantidas.')) return;
  sync();
});
// Lista M3U que so abre no seu aparelho: voce baixa o arquivo e o editor le daqui.
$('#btn-m3u-file').addEventListener('click', () => $('#m3u-file').click());
$('#m3u-file').addEventListener('change', (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (f) sync(f);
});
$('#btn-publish').addEventListener('click', publish);
$('#btn-link').addEventListener('click', showLink);
function aplicarSelMode() {
  document.body.classList.toggle('selmode', selMode);
  $('#btn-selmode').classList.toggle('on', selMode);
  $('#btn-selmode').title = selMode
    ? 'Desligar: volta a clicar para abrir e editar um de cada vez'
    : 'Ligar: clique em qualquer ponto da linha para ir marcando vários';
}

$('#btn-selmode').addEventListener('click', () => {
  selMode = !selMode;
  localStorage.setItem('iptv_selmode', selMode ? '1' : '0');
  // trocar de modo começa com a seleção limpa, para não agir sobre o que ficou para trás
  clearCatSel(); clearSel();
  aplicarSelMode();
  renderCats(); renderList();
  toast(selMode
    ? 'Seleção múltipla ligada — clique nas linhas para ir marcando'
    : 'Seleção múltipla desligada');
});

$('#btn-new-cat').addEventListener('click', newCat);
$('#btn-flatten').addEventListener('click', () => flattenAll().catch((e) => toast('Falhou: ' + e.message, 5000)));
$('#btn-folders').addEventListener('click', () => document.body.classList.add('drawer-open'));
$('#drawer-shade').addEventListener('click', closeDrawer);

document.querySelector('.subbar').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-cact]');
  if (b && !b.disabled) catBulkAction(b.dataset.cact);
});

$('#cat-sel-all').addEventListener('change', (e) => {
  const filtro = $('#cat-search').value.trim().toLowerCase();
  clearCatSel();
  if (e.target.checked) {
    for (const c of catsOf(kind)) {
      if (!filtro || c.name.toLowerCase().includes(filtro)) selCats.add(c.id);
    }
  }
  renderCats();
});
$('#cat-search').addEventListener('input', renderCats);
$('#item-search').addEventListener('input', () => { renderList(); });
$('#show-hidden').addEventListener('change', renderList);

$('#sel-all').addEventListener('change', (e) => {
  selected.clear();
  if (e.target.checked) for (const i of view) selected.add(idOf(kind, catalog[kind][i]));
  drawRows(); updateSelInfo();
});

$('#bulkbar').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || b.disabled) return;
  const act = b.dataset.act;
  if (act === 'move') pickFolder(`Mover ${selected.size} item(ns) para…`, moveSelectedTo);
  if (act === 'rename') bulkRename();
  if (act === 'hide' || act === 'show') {
    for (const it of selectedItems()) patch(kind, idOf(kind, it), { h: act === 'hide' ? 1 : null });
    toast(`${selected.size} item(ns) ${act === 'hide' ? 'ocultado(s)' : 'exibido(s)'}`);
    renderCats(); renderList();
  }
  if (act === 'reset') {
    for (const it of selectedItems()) state.items[kind][idOf(kind, it)] &&
      patch(kind, idOf(kind, it), { n: null, c: null, h: null });
    dirty = true;
    if (kind === 'live') unificarCanais();
    renderCats(); renderList(); toast('Itens restaurados ao original');
  }
  if (act === 'top' || act === 'bottom') itensParaExtremo(act === 'top');
  if (act === 'none') { clearSel(); drawRows(); }
});

document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, textarea')) return;
  if ((e.metaKey || e.ctrlKey) && e.key === 'a') {
    e.preventDefault();
    for (const i of view) selected.add(idOf(kind, catalog[kind][i]));
    drawRows(); updateSelInfo();
  }
  if (e.key === 'Escape') {
    if (selCats.size) { clearCatSel(); renderCats(); }
    clearSel(); drawRows();
  }
});

window.addEventListener('beforeunload', (e) => {
  if (dirty) { e.preventDefault(); e.returnValue = ''; }
});

// salva as edicoes de tempos em tempos, para nao perder trabalho
setInterval(() => { if (dirty && token && state) saveState().catch(() => {}); }, 30000);

if (token) start();
