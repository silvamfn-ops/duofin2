import { uid } from './config.js';

const DB_STORAGE_KEY = 'duofin2-state-v1';
const OUTBOX_KEY = 'duofin2-outbox-v1';
const IDB_NAME = 'duofin2-indexeddb-v1';
const IDB_VERSION = 1;
const IDB_STORE = 'kv';

let idbPromise = null;
let outboxCache = null;
let outboxInitialized = false;

function openIdb() {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB indisponível neste navegador.'));
  }
  if (!idbPromise) {
    idbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        idbPromise = null;
        reject(req.error || new Error('Erro ao abrir IndexedDB.'));
      };
    });
  }
  return idbPromise;
}

async function idbGet(key) {
  const db = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readonly');
    const store = tx.objectStore(IDB_STORE);
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key, value) {
  const db = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    const store = tx.objectStore(IDB_STORE);
    const req = store.put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || req.error);
    tx.onabort = () => reject(tx.error || req.error);
  });
}

async function idbRemove(key) {
  const db = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    const store = tx.objectStore(IDB_STORE);
    store.delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function normalizeLoadedState(raw) {
  if (raw && raw.household && Array.isArray(raw.transactions)) {
    raw.categories = Array.isArray(raw.categories) ? raw.categories : [];
    raw.credit_cards = Array.isArray(raw.credit_cards) ? raw.credit_cards : [];
    raw.savings_goals = Array.isArray(raw.savings_goals) ? raw.savings_goals : [];
    raw.recurring_expenses = Array.isArray(raw.recurring_expenses) ? raw.recurring_expenses : [];
    raw.meta = raw.meta || { category_rules: [], handled_rollovers: [], updated_at: Date.now() };
    return raw;
  }
  return null;
}

function readLegacyLocalStorage(key) {
  try {
    const txt = localStorage.getItem(key);
    return txt ? JSON.parse(txt) : null;
  } catch {
    return null;
  }
}

function removeLegacyLocalStorage(key) {
  try {
    localStorage.removeItem(key);
  } catch {}
}

export function createInitialState() {
  const nowTs = Date.now();
  const seed = Math.random().toString(36).slice(2, 7);
  const defaultCats = [
    ['Habitação', 850],
    ['Supermercado', 450],
    ['Água, luz e gás', 180],
    ['Transportes', 250],
    ['Telecomunicações', 70],
    ['Saúde e farmácia', 80],
    ['Crianças e família', 150],
    ['Restaurantes e lazer', 150],
    ['Vestuário e pessoal', 120],
    ['Outros / imprevistos', 300]
  ];

  return {
    household: {
      id: null,
      name: 'Orçamento do Casal',
      income_ref: 3200,
      cycle_grouping_days: 14,
      adult1_name: 'Adulto 1',
      adult2_name: 'Adulto 2',
      auto_adjust_budgets: false,
      updated_at: nowTs
    },
    categories: defaultCats.map(([name, budget], idx) => ({
      id: `cat-${seed}-${idx + 1}`,
      name,
      budget,
      locked: false,
      sort_order: idx + 1,
      updated_at: nowTs
    })),
    credit_cards: [],
    savings_goals: [],
    recurring_expenses: [],
    transactions: [],
    meta: {
      category_rules: [],
      handled_rollovers: [],
      updated_at: nowTs
    }
  };
}

/**
 * Inicializa o armazenamento IndexedDB no arranque da aplicação e migra
 * automaticamente qualquer estado/outbox antigo que ainda esteja no localStorage,
 * libertando a quota do domínio.
 */
export async function initStorage() {
  // 1. Migrar e carregar outbox primeiro para não perder alterações offline pendentes
  try {
    const legacyOutbox = readLegacyLocalStorage(OUTBOX_KEY);
    const idbOutbox = await idbGet(OUTBOX_KEY);
    let mergedOutbox = Array.isArray(idbOutbox) ? idbOutbox : [];
    if (Array.isArray(legacyOutbox) && legacyOutbox.length > 0) {
      const seen = new Set(
        mergedOutbox.map(i => `${i.table}:${i.record?.id || i.record?.household_id || 'singleton'}:${i.queuedAt}`)
      );
      for (const item of legacyOutbox) {
        const k = `${item.table}:${item.record?.id || item.record?.household_id || 'singleton'}:${item.queuedAt}`;
        if (!seen.has(k)) {
          mergedOutbox.push(item);
          seen.add(k);
        }
      }
      await idbSet(OUTBOX_KEY, mergedOutbox);
      removeLegacyLocalStorage(OUTBOX_KEY);
    } else if (legacyOutbox !== null) {
      removeLegacyLocalStorage(OUTBOX_KEY);
    }
    outboxCache = mergedOutbox;
    outboxInitialized = true;
  } catch (e) {
    console.warn('Fallback outbox para memória/localStorage:', e);
    if (!outboxInitialized) {
      outboxCache = readLegacyLocalStorage(OUTBOX_KEY) || [];
      outboxInitialized = true;
    }
  }

  // 2. Migrar e carregar estado principal
  try {
    const legacyState = normalizeLoadedState(readLegacyLocalStorage(DB_STORAGE_KEY));
    const idbState = normalizeLoadedState(await idbGet(DB_STORAGE_KEY));

    if (legacyState) {
      const legacyTs = Number(legacyState.household?.updated_at) || 0;
      const idbTs = Number(idbState?.household?.updated_at) || 0;
      if (!idbState || legacyTs >= idbTs) {
        await idbSet(DB_STORAGE_KEY, legacyState);
        removeLegacyLocalStorage(DB_STORAGE_KEY);
        return legacyState;
      }
      removeLegacyLocalStorage(DB_STORAGE_KEY);
      return idbState;
    }

    if (idbState) {
      return idbState;
    }
  } catch (e) {
    console.warn('Erro ao inicializar estado no IndexedDB:', e);
    const fallback = normalizeLoadedState(readLegacyLocalStorage(DB_STORAGE_KEY));
    if (fallback) return fallback;
  }

  return createInitialState();
}

export async function loadLocalState() {
  return initStorage();
}

let pendingStateToSave = null;
let saveInFlight = false;

async function flushStateSaveQueue() {
  if (saveInFlight || !pendingStateToSave) return;
  saveInFlight = true;
  while (pendingStateToSave) {
    const snapshot = pendingStateToSave;
    pendingStateToSave = null;
    try {
      await idbSet(DB_STORAGE_KEY, snapshot);
      // Garante que qualquer cópia residual no localStorage é removida para não ocupar quota
      removeLegacyLocalStorage(DB_STORAGE_KEY);
    } catch (e) {
      console.warn('Erro ao gravar estado no IndexedDB:', e);
      try {
        localStorage.setItem(DB_STORAGE_KEY, JSON.stringify(snapshot));
      } catch (lsErr) {
        console.error('Falha crítica ao persistir estado localmente:', lsErr);
      }
    }
  }
  saveInFlight = false;
}

export function saveLocalState(state) {
  // Faz snapshot estruturado ou JSON para evitar mutações concorrentes durante a escrita assíncrona
  try {
    pendingStateToSave = typeof structuredClone === 'function'
      ? structuredClone(state)
      : JSON.parse(JSON.stringify(state));
  } catch {
    pendingStateToSave = state;
  }
  return flushStateSaveQueue();
}

function persistOutboxAsync(queue) {
  idbSet(OUTBOX_KEY, queue)
    .then(() => removeLegacyLocalStorage(OUTBOX_KEY))
    .catch(e => {
      console.warn('Erro ao gravar outbox no IndexedDB:', e);
      try {
        localStorage.setItem(OUTBOX_KEY, JSON.stringify(queue));
      } catch {}
    });
}

export function getOutbox() {
  if (!outboxInitialized) {
    outboxCache = readLegacyLocalStorage(OUTBOX_KEY) || [];
    outboxInitialized = true;
  }
  return outboxCache;
}

export function enqueueOutbox(table, record) {
  const queue = getOutbox();
  const keyId = record.id || record.household_id || 'singleton';
  const filtered = queue.filter(
    item => !(item.table === table && (item.record?.id || item.record?.household_id || 'singleton') === keyId)
  );
  filtered.push({
    table,
    record: { ...record },
    queuedAt: Date.now()
  });
  outboxCache = filtered;
  persistOutboxAsync(filtered);
}

export function clearOutboxItems(processedKeys) {
  const set = new Set(processedKeys);
  const remaining = getOutbox().filter(item => {
    const k = `${item.table}:${item.record?.id || item.record?.household_id || 'singleton'}:${item.queuedAt}`;
    return !set.has(k);
  });
  outboxCache = remaining;
  persistOutboxAsync(remaining);
}

export function clearAllOutbox() {
  outboxCache = [];
  outboxInitialized = true;
  idbRemove(OUTBOX_KEY).catch(() => {});
  removeLegacyLocalStorage(OUTBOX_KEY);
}

export function convertLegacyV1Backup(legacyJson) {
  if (!legacyJson || !legacyJson.settings || !Array.isArray(legacyJson.transactions)) {
    throw new Error('O ficheiro não corresponde a um backup válido do DuoFin.');
  }
  const nowTs = Date.now();
  const s = legacyJson.settings;
  const people = Array.isArray(s.people) ? s.people : ['Adulto 1', 'Adulto 2'];

  const state = createInitialState();
  state.household = {
    id: null,
    name: 'Orçamento do Casal',
    income_ref: Number(s.income) || 3200,
    cycle_grouping_days: Number(s.cycleGroupingDays ?? 14),
    adult1_name: people[0] || 'Adulto 1',
    adult2_name: people[1] || 'Adulto 2',
    auto_adjust_budgets: !!s.autoAdjustBudgets,
    updated_at: nowTs
  };

  state.categories = (s.categories || []).map((c, idx) => ({
    id: uid(`cat-v1-${idx}`),
    name: c.name,
    budget: Number(c.budget) || 0,
    locked: !!c.locked,
    sort_order: idx + 1,
    updated_at: Number(c.updatedAt) || nowTs
  }));

  state.credit_cards = (legacyJson.creditCards || []).map(c => ({
    id: String(c.id),
    name: c.name,
    card_limit: Number(c.limit) || 0,
    initial_debt: Number(c.initialDebt) || 0,
    owner: c.owner || 'Conta conjunta',
    updated_at: Number(c.updatedAt) || nowTs
  }));

  state.savings_goals = (legacyJson.savingsGoals || []).map(g => ({
    id: String(g.id),
    name: g.name,
    target: Number(g.target) || 0,
    deadline: g.deadline || null,
    status: g.status || 'active',
    updated_at: Number(g.updatedAt) || nowTs
  }));

  state.recurring_expenses = (legacyJson.recurringExpenses || []).map(r => ({
    id: String(r.id),
    description: r.description,
    amount: Number(r.amount) || 0,
    category: r.category,
    person: r.person || 'Conta conjunta',
    day_of_month: Number(r.day) || 1,
    start_month: r.startMonth,
    end_month: r.endMonth || null,
    active: r.active !== false,
    updated_at: Number(r.updatedAt) || nowTs
  }));

  state.transactions = (legacyJson.transactions || []).map(t => ({
    id: String(t.id),
    date: t.date,
    type: t.type,
    description: t.description,
    amount: Number(t.amount) || 0,
    category: t.category || 'Outros / imprevistos',
    person: t.person || 'Conta conjunta',
    status: t.status || 'confirmed',
    credit_card_id: t.creditCardId ? String(t.creditCardId) : null,
    goal_id: t.goalId ? String(t.goalId) : null,
    recurrence_id: t.recurrenceId ? String(t.recurrenceId) : null,
    occurrence_key: t.occurrenceKey || null,
    installment_group_id: t.installmentGroupId || null,
    counts_for_cycle: t.countsForCycle !== false,
    updated_at: Number(t.updatedAt) || nowTs
  }));

  state.meta = {
    category_rules: Array.isArray(s.categoryRules) ? s.categoryRules : [],
    handled_rollovers: Array.isArray(legacyJson.handledCycleRollovers) ? legacyJson.handledCycleRollovers : [],
    updated_at: nowTs
  };

  return state;
}
