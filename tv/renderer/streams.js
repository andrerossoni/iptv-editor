/**
 * O que cada streaming mostra agora, no Brasil:
 *  - Netflix: o Top 10 oficial da semana (netflix.com/tudum/top10/brazil);
 *  - todos: o "em alta" do dia e as novidades com data (JustWatch), e em qual
 *    servico esta cada titulo da sua lista (catalogo de cada um, 1x por semana).
 * O TMDB (trends.js) continua dando logos, generos e semelhantes.
 *
 * Titulo do Top 10 ou das novidades que nao esta na sua lista fica de fora;
 * o Top 10 mantem o numero da posicao real no ranking.
 */

const SERVICES = [
  { code: 'nfx', tmdb: 8, name: 'Netflix', color: '#e50914', em: 'na' },
  { code: 'prv', tmdb: 119, name: 'Prime Video', color: '#1a98ff', em: 'no' },
  { code: 'dnp', tmdb: 337, name: 'Disney+', color: '#113ccf', em: 'no' },
  { code: 'mxx', tmdb: 1899, name: 'HBO Max', color: '#7b2ff7', em: 'na' },
  { code: 'atp', tmdb: 350, name: 'Apple TV+', color: '#555', em: 'na' },
  { code: 'gop', tmdb: 307, name: 'Globoplay', color: '#ff4d2d', em: 'no' },
  { code: 'pmp', tmdb: 531, name: 'Paramount+', color: '#0064ff', em: 'no' },
  { code: 'cru', tmdb: 283, name: 'Crunchyroll', color: '#f47521', em: 'na' },
];
const OTHERS = { code: 'out', tmdb: 0, name: 'Outros', color: '#333', em: 'em' };

const DAY = 86400000;
const JW_URL = 'https://apis.justwatch.com/graphql';
const JW_CONTENT = 'title originalReleaseYear posterUrl externalIds { tmdbId } ... on MovieOrShowContent { originalTitle }';


const Streams = {
  cat: null, // { at, svc: { nfx: [entradas], ... } }   catalogo de cada servico, por popularidade
  day: null, // { at, pop: { nfx: [...] }, neu: { nfx: [...] } }   em alta e novidades do dia
  nf: null, // { at, movie: [...], series: [...] }   Top 10 oficial da Netflix
  touched: [],
  byTmdbId: new Map(),
  loading: null,

  get ready() {
    return !!(this.day || this.cat);
  },

  svc(code) {
    return SERVICES.find((s) => s.code === code) || (code === OTHERS.code ? OTHERS : null);
  },

  byTmdb(id) {
    return SERVICES.find((s) => s.tmdb === id) || null;
  },

  /* ---------------------------------------------------------------- rede */

  /** Pedido direto; se a TV barrar (site sem permissao para apps), vai pelo nosso servidor. */
  async ext(kind, arg) {
    const q = () => new URLSearchParams({ username: Data.cfg.user || '', password: Data.cfg.pass || '' });
    const direct = () =>
      kind === 'jw'
        ? fetch(JW_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: arg })
        : fetch(`https://www.netflix.com/tudum/top10/brazil${arg === 'tv' ? '/tv' : ''}`);
    const proxy = () =>
      kind === 'jw'
        ? fetch(`${Data.cfg.server}/ext/jw?${q()}`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: arg })
        : fetch(`${Data.cfg.server}/ext/netflix?${q()}&tipo=${arg}`);
    if (!store.get('ext-proxy', false)) {
      try {
        const res = await direct();
        if (res.ok) return res;
      } catch {
        store.set('ext-proxy', true);
      }
    }
    const res = await proxy();
    if (!res.ok) throw new Error(`streamings: ${res.status}`);
    return res;
  },

  async jw(query, variables = {}) {
    const res = await this.ext('jw', JSON.stringify({ query, variables: { c: 'BR', l: 'pt-BR', ...variables } }));
    const d = await res.json();
    if (d.errors) throw new Error(d.errors[0]?.message || 'JustWatch');
    return d.data;
  },

  entry(objectType, c, extra = {}) {
    if (!c) return null;
    return {
      k: objectType === 'MOVIE' ? 'movie' : 'series',
      t: c.title || '',
      o: c.originalTitle || '',
      y: c.originalReleaseYear || 0,
      tm: c.externalIds?.tmdbId || '',
      p: c.posterUrl || '',
      ...extra,
    };
  },

  /** Titulos do servico por popularidade no Brasil (hoje), de 100 em 100. */
  async popular(code, max) {
    const out = [];
    let after = null;
    while (out.length < max) {
      const d = await this.jw(
        `query($c: Country!, $l: Language!, $p: String!, $after: String) { popularTitles(country: $c, first: 100, after: $after, sortBy: POPULAR,
          filter: { packages: [$p], monetizationTypes: [FLATRATE] }) { pageInfo { endCursor hasNextPage }
          edges { node { objectType content(country: $c, language: $l) { ${JW_CONTENT} } } } } }`,
        { p: code, after }
      );
      const page = d.popularTitles;
      for (const e of page.edges) {
        const x = this.entry(e.node.objectType, e.node.content);
        if (x) out.push(x);
      }
      if (!page.pageInfo.hasNextPage) break;
      after = page.pageInfo.endCursor;
    }
    return out;
  },

  /** O que entrou no servico, com a data (temporada nova conta como novidade da serie). */
  async newOn(code) {
    const d = await this.jw(
      `query($c: Country!, $l: Language!, $p: String!) { newTitles(country: $c, first: 100, filter: { packages: [$p], monetizationTypes: [FLATRATE] }) {
        edges { newOffer(platform: WEB) { dateCreated } node { __typename
          ... on Movie { content(country: $c, language: $l) { ${JW_CONTENT} } }
          ... on Season { content(country: $c, language: $l) { seasonNumber }
            show { content(country: $c, language: $l) { ${JW_CONTENT} } } } } } } }`,
      { p: code }
    );
    const out = [];
    const seen = new Set();
    for (const e of d.newTitles.edges) {
      const n = e.node;
      const season = n.__typename === 'Season';
      const x = this.entry(season ? 'SHOW' : 'MOVIE', season ? n.show?.content : n.content, {
        d: e.newOffer?.dateCreated || '',
        s: season ? n.content?.seasonNumber || 0 : 0,
      });
      const id = x && `${x.k}:${x.tm || norm(x.t)}`;
      if (!x || seen.has(id)) continue;
      seen.add(id);
      out.push(x);
    }
    return out.sort((a, b) => (b.d > a.d ? 1 : b.d < a.d ? -1 : 0));
  },

  /** Top 10 oficial da Netflix: titulos em ingles, convertidos para o titulo em portugues. */
  async netflixTop10() {
    const read = async (tipo) => {
      const html = await (await this.ext('nf', tipo)).text();
      const out = [];
      const re = /"top10Video":\{"__typename":"Top10PulseVideo","title":"((?:[^"\\]|\\.)*)".*?"releaseYear":(\d+|null),"parentShow":(null|\{[^}]*"title":"((?:[^"\\]|\\.)*)"\})/g;
      let m;
      while ((m = re.exec(html)) && out.length < 10) {
        const raw = m[4] || m[1];
        let title;
        try {
          title = JSON.parse(`"${raw}"`);
        } catch {
          title = raw.replace(/\\(.)/g, '$1');
        }
        if (!out.some((x) => x.t === title)) out.push({ t: title, y: +m[2] || 0 });
      }
      return out;
    };
    const [movie, series] = await Promise.all([read(''), read('tv')]);
    const nfxCat = this.cat?.svc?.nfx || [];
    const resolve = async (kind, x) => {
      // 1) o catalogo da Netflix no JustWatch tem o titulo original e o em portugues
      const n = norm(x.t);
      const hit = nfxCat.find((e) => e.k === kind && (norm(e.o) === n || norm(e.t) === n));
      if (hit) return { ...hit };
      // 2) busca no TMDB pelo titulo em ingles
      try {
        const type = kind === 'movie' ? 'movie' : 'tv';
        const d = await native.tmdb(`/search/${type}?query=${encodeURIComponent(x.t)}&language=pt-BR`, 7 * DAY);
        const r = d?.results?.[0];
        if (r) {
          return {
            k: kind,
            t: r.title || r.name || x.t,
            o: r.original_title || r.original_name || x.t,
            y: +String(r.release_date || r.first_air_date || '').slice(0, 4) || x.y,
            tm: String(r.id),
            tp: r.poster_path || '',
          };
        }
      } catch {}
      return { k: kind, t: x.t, o: x.t, y: x.y, tm: '' };
    };
    return {
      movie: await Promise.all(movie.map((x) => resolve('movie', x))),
      series: await Promise.all(series.map((x) => resolve('series', x))),
    };
  },

  /** Roda varias tarefas com poucas ao mesmo tempo (nao sobrecarrega a TV nem o site). */
  async pool(tasks, n = 3) {
    let i = 0;
    const out = [];
    await Promise.all(
      Array.from({ length: n }, async () => {
        while (i < tasks.length) {
          const k = i++;
          try {
            out[k] = await tasks[k]();
          } catch (err) {
            out[k] = null;
            console.warn('Streamings:', err.message);
          }
        }
      })
    );
    return out;
  },

  /**
   * Usa o que estiver guardado e atualiza o que venceu: em alta e novidades a
   * cada 12 h, Top 10 da Netflix a cada 24 h, catalogo de cada servico por semana.
   */
  async load(onChange) {
    if (this.loading) return this.loading;
    this.loading = (async () => {
      const [cat, day, nf] = await Promise.all(['streams-cat', 'streams-day', 'streams-nf'].map((k) => native.cacheGet(k).catch(() => null)));
      this.cat = cat;
      this.day = day;
      this.nf = nf;
      if (this.ready) {
        this.apply();
        onChange?.();
      }
      const now = Date.now();

      if (!day || now - day.at > 12 * 3600000) {
        const codes = SERVICES.map((s) => s.code);
        const pops = await this.pool(codes.map((c) => () => this.popular(c, 200)));
        const neus = await this.pool(codes.map((c) => () => this.newOn(c)));
        if (pops.some(Boolean)) {
          const fresh = { at: now, pop: {}, neu: {} };
          codes.forEach((c, i) => {
            fresh.pop[c] = pops[i] || this.day?.pop?.[c] || [];
            fresh.neu[c] = neus[i] || this.day?.neu?.[c] || [];
          });
          this.day = fresh;
          native.cacheSet('streams-day', fresh);
          this.apply();
          onChange?.();
        }
      }

      if (!nf || now - nf.at > DAY) {
        try {
          const top = await this.netflixTop10();
          if (top.movie.length || top.series.length) {
            this.nf = { at: now, ...top };
            native.cacheSet('streams-nf', this.nf);
            this.apply();
            onChange?.();
          }
        } catch (err) {
          console.warn('Top 10 Netflix:', err.message);
        }
      }

      // Catalogo completo (em qual servico esta cada titulo): pesado, entao 1x por semana e sem pressa.
      if (!cat || now - cat.at > 7 * DAY) {
        const codes = SERVICES.map((s) => s.code);
        // Poster so na Netflix (o Top 10 dela usa o catalogo para achar o titulo e a capa).
        const lists = await this.pool(codes.map((c) => () => this.popular(c, 12000).then((l) => (c === 'nfx' ? l : l.map(({ p, ...e }) => e)))), 2);
        if (lists.some((l) => l?.length)) {
          const full = { at: now, svc: {} };
          codes.forEach((c, i) => (full.svc[c] = lists[i]?.length ? lists[i] : this.cat?.svc?.[c] || []));
          this.cat = full;
          native.cacheSet('streams-cat', full);
          this.apply();
          onChange?.();
        }
      }
    })().finally(() => (this.loading = null));
    return this.loading;
  },

  /* ------------------------------------------------- cruzar com a lista */

  /** Acha a entrada na sua lista: pelo codigo do TMDB (series costumam ter) ou pelo titulo e ano. */
  match(e) {
    if (!e) return null;
    // Top 10 da Netflix vem com o titulo em ingles: o catalogo da Netflix traz o original e o em portugues.
    if (!e.tm && this.nfxIdx) {
      const full = this.nfxIdx.get(`${e.k}|${norm(e.t)}`);
      if (full) e = { ...full, p: full.p || e.p, tp: e.tp };
    }
    if (e.tm) {
      const hit = this.byTmdbId.get(`${e.k}:${e.tm}`);
      if (hit) return hit;
    }
    return Data.findTmdb(e.k, { title: e.t, original_title: e.o, release_date: e.y ? String(e.y) : '' });
  },

  /** Roda de novo sempre que o catalogo ou os dados dos streamings mudam. */
  apply() {
    Memo.clear();
    for (const it of this.touched) {
      delete it.svcs;
      delete it.svcRank;
      delete it.svcMain;
    }
    this.touched = [];
    this.byTmdbId = new Map();
    this.nfxIdx = new Map();
    for (const e of this.cat?.svc?.nfx || []) {
      for (const t of [e.o, e.t]) if (t && !this.nfxIdx.has(`${e.k}|${norm(t)}`)) this.nfxIdx.set(`${e.k}|${norm(t)}`, e);
    }
    for (const it of [...Data.items.movie, ...Data.items.series]) if (it.tmdb) this.byTmdbId.set(`${it.kind}:${it.tmdb}`, it);

    const mark = (it, code, pos) => {
      const s = this.svc(code);
      if (!it.svcs) {
        it.svcs = [];
        it.svcRank = {};
        this.touched.push(it);
      }
      if (!it.svcs.includes(s.tmdb)) it.svcs.push(s.tmdb);
      if (it.svcRank[code] == null || pos < it.svcRank[code]) it.svcRank[code] = pos;
    };
    for (const s of SERVICES) {
      (this.cat?.svc?.[s.code] || []).forEach((e, i) => {
        const it = this.match(e);
        if (it) mark(it, s.code, 1000 + i);
      });
      // O "em alta" de hoje vale mais que a ordem da semana.
      (this.day?.pop?.[s.code] || []).forEach((e, i) => {
        const it = this.match(e);
        if (it) mark(it, s.code, i);
      });
    }
    // Servico principal (logo no card) quando a pasta do editor ou o TMDB nao disserem.
    // (onde ele esta mais popular; vale mais que a pasta do provedor, que as vezes erra o servico)
    for (const it of this.touched) {
      const best = Object.entries(it.svcRank).sort((a, b) => a[1] - b[1])[0];
      it.svcMain = (best && this.svc(best[0])?.tmdb) || 0;
    }
  },

  /** Esta no servico? Pelo JustWatch, pela pasta do editor ou pelo "em alta" do TMDB. */
  isOn(it, code) {
    if (code === OTHERS.code) return !it.svcs?.length && !it.prov;
    const s = this.svc(code);
    return !!(it.svcs?.includes(s.tmdb) || it.prov === s.tmdb || it.trend?.provs?.includes(s.tmdb));
  },

  /** Tudo da sua lista que esta no servico, do mais popular la para o menos. */
  items(code, kind) {
    return Memo.get(`svc:${code}:${kind}`, () => {
      const list = pool(kind).filter((it) => this.isOn(it, code));
      const pos = (it) => it.svcRank?.[code] ?? 1e6;
      const r = new Map(list.map((x) => [x, rank(x)]));
      return list.sort((a, b) => pos(a) - pos(b) || r.get(b) - r.get(a));
    });
  },

  /** Top 10: oficial na Netflix; nos outros, os 10 mais populares hoje no Brasil. Com os indisponiveis. */
  top10(code, kind) {
    return Memo.get(`top10:${code}:${kind}`, () => {
      const src = code === 'nfx' && this.nf?.[kind]?.length ? this.nf[kind] : (this.day?.pop?.[code] || []).filter((e) => e.k === kind).slice(0, 10);
      // So o que esta na sua lista; o numero continua sendo a posicao real no ranking.
      return src
        .slice(0, 10)
        .map((e, i) => ({ item: this.match(e), rank: i + 1 }))
        .filter((x) => x.item && !x.item.adult);
    });
  },

  get netflixOfficial() {
    return !!(this.nf?.movie?.length || this.nf?.series?.length);
  },

  /** Novidades do servico (mais novas primeiro), com os indisponiveis apagados. */
  fresh(code, kind, n = 40) {
    return Memo.get(`fresh:${code}:${kind}`, () =>
      (this.day?.neu?.[code] || [])
        .filter((e) => !kind || e.k === kind)
        .map((e) => {
          const it = this.match(e);
          const sub = [e.s ? `Temporada ${e.s}` : '', e.d ? `chegou ${new Date(`${e.d}T12:00`).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })}` : ''].filter(Boolean).join('  ·  ');
          return { item: it && !it.adult ? it : null, sub };
        })
        .filter((x, i, all) => x.item && all.findIndex((y) => y.item === x.item) === i)
        .slice(0, n)
    );
  },

  /** Em alta hoje no servico, so o que voce pode assistir (depois do Top 10). */
  trending(code, kind, n = 40) {
    return Memo.get(`trend:${code}:${kind}`, () => {
      const seen = new Set();
      const out = [];
      for (const e of this.day?.pop?.[code] || []) {
        if (kind && e.k !== kind) continue;
        const it = this.match(e);
        if (!it || it.adult || seen.has(it.key)) continue;
        seen.add(it.key);
        out.push(it);
        if (out.length >= n) break;
      }
      return out;
    });
  },

  /** Inicio: em alta hoje somando todos os servicos (os maiores pesam mais). */
  allTrending(kind, n = 40) {
    return Memo.get(`alltrend:${kind}:${n}`, () => {
      const score = new Map();
      const weight = { nfx: 1, prv: 0.9, dnp: 0.8, mxx: 0.8, gop: 0.6, atp: 0.5, pmp: 0.5, cru: 0.4 };
      for (const s of SERVICES) {
        (this.day?.pop?.[s.code] || []).slice(0, 60).forEach((e, i) => {
          if (kind && e.k !== kind) return;
          const it = this.match(e);
          if (!it || it.adult) return;
          score.set(it, (score.get(it) || 0) + (weight[s.code] || 0.4) / (1 + i / 8));
        });
      }
      return [...score].sort((a, b) => b[1] - a[1]).slice(0, n).map(([it]) => it);
    });
  },

  /** Inicio: o que chegou nos streamings nos ultimos dias e esta na sua lista. */
  allFresh(n = 40) {
    return Memo.get(`allfresh:${n}`, () => {
      const all = [];
      for (const s of SERVICES) for (const e of this.day?.neu?.[s.code] || []) all.push({ e, code: s.code });
      all.sort((a, b) => (b.e.d > a.e.d ? 1 : b.e.d < a.e.d ? -1 : 0));
      const seen = new Set();
      const out = [];
      for (const { e } of all) {
        const it = this.match(e);
        if (!it || it.adult || seen.has(it.key)) continue;
        seen.add(it.key);
        out.push({ item: it, sub: e.s ? `Temporada ${e.s} nova` : 'Novo no streaming' });
        if (out.length >= n) break;
      }
      return out;
    });
  },

  /** Quantos titulos da sua lista cada servico tem (para os cards da tela Filmes e Series). */
  count(code) {
    return this.items(code, null).length;
  },
};
