/*
 * BodyLiquidPersistence v2 — mL-canonical internal body liquids.
 *
 * Model:
 *   - Canonical state: V.__blpState.ml[part][liquid] in millilitres (mL), for
 *     all bodyliquid parts. Vanilla V.player.bodyliquid[part][liquid] (0-5)
 *     is a projection: ceil(mL / (capacityMl / 5)), clamped to 0..5.
 *   - Capacity defaults: mouth 50 mL, vagina 100 mL, anus 100 mL, other parts
 *     100 mL. Override via window.BodyLiquidPersistenceConfig.capacityMl.
 *   - Internal liquid decay acts on mL continuously with elapsed in-game time
 *     (default 10 mL/hour per internal part, scaled by projected stage: stage 5
 *     fastest, stage 1 slowest), proportionally across liquid types in that
 *     part, then re-projects vanilla points. Decay events may show bilingual
 *     stage-specific descriptive text and conditionally add stress.
 *   - <<bodyliquid>> widget calls are intercepted so additions/removals update
 *     canonical mL and accumulate received-mL statistics (all parts).
 *   - Direct writes to $player.bodyliquid are reconciled on passage events.
 *   - Washing/water only clears/decrements outerbodyparts; internal stays.
 *
 * Settings UI:
 *   - With Maplebirch: 选项 → 模组设置 → 体内液体保留
 *   - Without Maplebirch: appended to vanilla Options → General
 */
(function () {
	'use strict';

	var STATE_VERSION = 2;
	var DEFAULT_DECAY_ML_PER_HOUR = 10;
	var MIN_DECAY_ML_PER_HOUR = 1;
	var MAX_DECAY_ML_PER_HOUR = 200;
	var DEFAULT_DECAY_POINT_MULTIPLIERS = { '5': 2.0, '4': 1.5, '3': 1.0, '2': 0.65, '1': 0.35 };
	var MIN_DECAY_POINT_MULTIPLIER = 0.05;
	var MAX_DECAY_POINT_MULTIPLIER = 10;
	var DEFAULT_DECAY_NOTICE_CHANCE = 0.35;
	var DEFAULT_DECAY_NOTICE_COOLDOWN_MINUTES = 30;
	var DEFAULT_DECAY_NOTICE_STRESS_CHANCE = { '5': 0.85, '4': 0.65, '3': 0.45, '2': 0.25, '1': 0.12 };
	var DEFAULT_DECAY_NOTICE_STRESS_UNITS = { '5': 3, '4': 2, '3': 1.5, '2': 1, '1': 0.5 };
	var DEFAULT_CAPACITY_ML = 100;
	var DEFAULT_CAPACITIES_ML = { mouth: 50, vagina: 100, anus: 100, default: 100 };
	var MIN_CAPACITY_ML = 5;
	var MAX_CAPACITY_ML = 1000;
	var DEFAULT_SPECIES_ML_FACTORS = {
		human: 1.0, player: 1.0,
		dog: 0.75, wolf: 0.9, fox: 0.65, cat: 0.55, rabbit: 0.5, bird: 0.45, hawk: 0.5,
		horse: 2.0, centaur: 2.0, bull: 1.7, cow: 1.6, pig: 1.8, boar: 1.6, bear: 1.5,
		elephant: 2.5, goat: 0.7, sheep: 0.7, lizard: 0.9, snake: 0.7, spider: 0.6,
		bee: 0.3, worm: 0.4, tentacle: 1.3, plant: 1.15, slime: 1.05, octopus: 1.4,
		dolphin: 1.3, shark: 1.4, eel: 0.8, orc: 1.2, goblin: 0.9
	};
	// Typical semen ejaculate volumes in mL (real-world approximate averages).
	// These are used for <<bodyliquid ... semen>> additions when donor context
	// differentiation is enabled, then multiplied by size factor and ±25% roll:
	//   human ~3.5 (2-6), boar/pig ~200 (150-250/300), stallion ~80 (60-100),
	//   bull ~8 (4-10), ram/sheep/goat ~1 (0.8-1.2), dog ~10 (1-20).
	var DEFAULT_SPECIES_EJACULATE_ML = {
		human: 3.5, player: 3.5,
		pig: 200, boar: 200,
		horse: 80, centaur: 80,
		bull: 8, cow: 8,
		ram: 1, sheep: 1, goat: 1,
		dog: 10, wolf: 10, fox: 4,
		cat: 0.25, rabbit: 1, bear: 10,
		elephant: 100, lizard: 1, snake: 1,
		bird: 0.2, hawk: 0.2, octopus: 10,
		tentacle: 30, plant: 15, slime: 20,
		dolphin: 20, shark: 20, eel: 5,
		orc: 8, goblin: 2
	};
	var DEFAULT_SIZE_ML_FACTORS = { '0': 0.4, '1': 0.6, '2': 0.85, '3': 1.0, '4': 1.3, '5': 1.65, '6': 2.0 };
	var STATE_KEY = '__blpState';
	var OPTION_KEY = 'bodyLiquidPersistence';
	var MB_OPTION_KEY = 'BodyLiquidPersistence';
	var RESTORE_PASSAGES = ['Livestock Power Wash Cows Wash 2'];
	var STD_PARTS = ['neck', 'rightarm', 'leftarm', 'thigh', 'bottom', 'tummy', 'chest', 'face', 'hair', 'feet', 'vaginaoutside', 'penis', 'vagina', 'anus', 'mouth'];
	var STD_LIQUIDS = ['goo', 'semen', 'nectar'];
	var STD_INNER = ['vagina', 'anus', 'mouth'];
	var PART_NAMES_ZH = {
		neck: '颈部', rightarm: '右臂', leftarm: '左臂', thigh: '大腿', bottom: '臀部',
		tummy: '腹部', chest: '胸部', face: '脸部', hair: '头发', feet: '足部',
		vaginaoutside: '外阴外侧', penis: '阴茎', vagina: '阴道', anus: '肛门', mouth: '口腔'
	};

	var savedInner = null;
	var optionsUIInstalled = false;
	var injectionBatchStack = [];

	// Normalize config, including migration from v1's decayMinutesPerPoint.
	var rawConfig = window.BodyLiquidPersistenceConfig || {};
	if (!(Number(rawConfig.decayMlPerHour) > 0)) {
		if (Number(rawConfig.decayMinutesPerPoint) > 0) {
			// v1 default was based on 20 mL per point at capacity 100 mL.
			rawConfig.decayMlPerHour = clampDecayMlPerHour(20 * 60 / Number(rawConfig.decayMinutesPerPoint));
		} else {
			rawConfig.decayMlPerHour = DEFAULT_DECAY_ML_PER_HOUR;
		}
	}
	if (!rawConfig.capacityMl || typeof rawConfig.capacityMl !== 'object') {
		rawConfig.capacityMl = {};
	}
	if (!(Number(rawConfig.capacityMl.mouth) > 0)) rawConfig.capacityMl.mouth = DEFAULT_CAPACITIES_ML.mouth;
	if (!(Number(rawConfig.capacityMl.vagina) > 0)) rawConfig.capacityMl.vagina = DEFAULT_CAPACITIES_ML.vagina;
	if (!(Number(rawConfig.capacityMl.anus) > 0)) rawConfig.capacityMl.anus = DEFAULT_CAPACITIES_ML.anus;
	if (!(Number(rawConfig.capacityMl.default) > 0)) rawConfig.capacityMl.default = DEFAULT_CAPACITIES_ML.default;
	if (typeof rawConfig.contextInjectionEnabled !== 'boolean') rawConfig.contextInjectionEnabled = true;
	if (typeof rawConfig.randomInjectionEnabled !== 'boolean') rawConfig.randomInjectionEnabled = true;
	if (typeof rawConfig.washNoticeEnabled !== 'boolean') rawConfig.washNoticeEnabled = true;
	if (typeof rawConfig.washNoticeLanguage !== 'string' || !rawConfig.washNoticeLanguage) rawConfig.washNoticeLanguage = 'auto';
	if (!(Number(rawConfig.washNoticeBaseStress) > 0)) rawConfig.washNoticeBaseStress = 12;
	if (!(Number(rawConfig.washNoticeMaxStress) >= Number(rawConfig.washNoticeBaseStress))) rawConfig.washNoticeMaxStress = 30;
	if (!rawConfig.decayPointMultipliers || typeof rawConfig.decayPointMultipliers !== 'object') {
		rawConfig.decayPointMultipliers = Object.assign({}, DEFAULT_DECAY_POINT_MULTIPLIERS);
	}
	if (typeof rawConfig.decayNoticeEnabled !== 'boolean') rawConfig.decayNoticeEnabled = true;
	if (!Number.isFinite(Number(rawConfig.decayNoticeChance)) || Number(rawConfig.decayNoticeChance) < 0 || Number(rawConfig.decayNoticeChance) > 1) {
		rawConfig.decayNoticeChance = DEFAULT_DECAY_NOTICE_CHANCE;
	}
	if (!Number.isFinite(Number(rawConfig.decayNoticeCooldownMinutes)) || Number(rawConfig.decayNoticeCooldownMinutes) < 0) {
		rawConfig.decayNoticeCooldownMinutes = DEFAULT_DECAY_NOTICE_COOLDOWN_MINUTES;
	}
	if (!rawConfig.decayNoticeStressChanceByStage || typeof rawConfig.decayNoticeStressChanceByStage !== 'object') {
		rawConfig.decayNoticeStressChanceByStage = Object.assign({}, DEFAULT_DECAY_NOTICE_STRESS_CHANCE);
	}
	if (!rawConfig.decayNoticeStressByStage || typeof rawConfig.decayNoticeStressByStage !== 'object') {
		rawConfig.decayNoticeStressByStage = Object.assign({}, DEFAULT_DECAY_NOTICE_STRESS_UNITS);
	}
	if (!(Number(rawConfig.injectionRandomMin) > 0)) rawConfig.injectionRandomMin = 0.75;
	if (!(Number(rawConfig.injectionRandomMax) >= Number(rawConfig.injectionRandomMin))) rawConfig.injectionRandomMax = 1.25;
	if (!rawConfig.speciesMlFactors || typeof rawConfig.speciesMlFactors !== 'object') {
		rawConfig.speciesMlFactors = Object.assign({}, DEFAULT_SPECIES_ML_FACTORS);
	}
	if (!rawConfig.sizeMlFactors || typeof rawConfig.sizeMlFactors !== 'object') {
		rawConfig.sizeMlFactors = Object.assign({}, DEFAULT_SIZE_ML_FACTORS);
	}
	if (!rawConfig.speciesEjaculateMl || typeof rawConfig.speciesEjaculateMl !== 'object') {
		rawConfig.speciesEjaculateMl = Object.assign({}, DEFAULT_SPECIES_EJACULATE_ML);
	}
	window.BodyLiquidPersistenceConfig = rawConfig;

	function getVariables() {
		var SC = window.SugarCube;
		return (SC && SC.State && SC.State.variables) || null;
	}

	function getSetup() {
		try {
			if (typeof setup !== 'undefined') return setup;
		} catch (e) { /* ignore */ }
		return window.setup;
	}

	function getPartInfo() {
		var setupObj = getSetup() || {};
		var bl = setupObj.bodyliquid || {};
		var parts = Array.isArray(bl.bodyparts) && bl.bodyparts.length ? bl.bodyparts : STD_PARTS;
		var liquids = Array.isArray(bl.liquidtype) && bl.liquidtype.length ? bl.liquidtype : STD_LIQUIDS;
		var inner = Array.isArray(bl.innerbodyparts) && bl.innerbodyparts.length ? bl.innerbodyparts : STD_INNER;
		var outer = Array.isArray(bl.outerbodyparts) && bl.outerbodyparts.length
			? bl.outerbodyparts
			: parts.filter(function (p) { return inner.indexOf(p) < 0; });
		return { parts: parts, liquids: liquids, inner: inner, outer: outer };
	}

	function clampNumber(value, min, max) {
		var n = Number(value);
		if (!Number.isFinite(n)) return min;
		return Math.max(min, Math.min(max, n));
	}

	function clampDecayMlPerHour(value) {
		var n = Number(value);
		if (!Number.isFinite(n) || n <= 0) return DEFAULT_DECAY_ML_PER_HOUR;
		return Math.max(MIN_DECAY_ML_PER_HOUR, Math.min(MAX_DECAY_ML_PER_HOUR, Math.round(n)));
	}

	function clampDecayPointMultiplier(value) {
		var n = Number(value);
		if (!Number.isFinite(n) || n <= 0) return 1;
		return Math.max(MIN_DECAY_POINT_MULTIPLIER, Math.min(MAX_DECAY_POINT_MULTIPLIER, Math.round(n * 100) / 100));
	}

	function clampChance(value, fallback) {
		var n = Number(value);
		if (!Number.isFinite(n)) return fallback;
		return Math.max(0, Math.min(1, n));
	}

	function clampPoint(value) {
		var n = Number(value);
		if (!Number.isFinite(n)) return 0;
		return Math.max(0, Math.min(5, Math.round(n)));
	}

	function clampCapacityMl(value) {
		var n = Number(value);
		if (!Number.isFinite(n)) return DEFAULT_CAPACITY_ML;
		return Math.max(MIN_CAPACITY_ML, Math.min(MAX_CAPACITY_ML, Math.round(n)));
	}

	function getOptionStores() {
		var V = getVariables();
		var result = { own: null, mb: null };
		if (!V || !V.options || typeof V.options !== 'object') return result;
		if (V.options[OPTION_KEY] && typeof V.options[OPTION_KEY] === 'object') result.own = V.options[OPTION_KEY];
		var mbStore = V.options.maplebirch ? V.options.maplebirch[MB_OPTION_KEY] : null;
		if (mbStore && typeof mbStore === 'object') result.mb = mbStore;
		return result;
	}

	function getConfiguredCapacityValue(key) {
		var stores = getOptionStores();
		var candidates = [stores.mb, stores.own];
		for (var i = 0; i < candidates.length; i++) {
			var store = candidates[i];
			if (store && store.capacityMl && typeof store.capacityMl === 'object') {
				var val = Number(store.capacityMl[key]);
				if (Number.isFinite(val) && val > 0) return clampCapacityMl(val);
			}
		}
		var cfg = window.BodyLiquidPersistenceConfig || {};
		var caps = cfg.capacityMl || {};
		if (Object.prototype.hasOwnProperty.call(caps, key)) {
			var cfgVal = Number(caps[key]);
			if (Number.isFinite(cfgVal) && cfgVal > 0) return clampCapacityMl(cfgVal);
		}
		var def = Number(DEFAULT_CAPACITIES_ML[key]);
		if (Number.isFinite(def) && def > 0) return def;
		return DEFAULT_CAPACITY_ML;
	}

	function getCapacityMl(part) {
		if (part === 'mouth' || part === 'vagina' || part === 'anus') {
			return getConfiguredCapacityValue(part);
		}
		if (part === 'default') return getConfiguredCapacityValue('default');
		// Per-part override in window config takes precedence for non-inner parts.
		var cfg = window.BodyLiquidPersistenceConfig || {};
		var caps = cfg.capacityMl || {};
		if (Object.prototype.hasOwnProperty.call(caps, part)) {
			var partCfg = Number(caps[part]);
			if (Number.isFinite(partCfg) && partCfg > 0) return clampCapacityMl(partCfg);
		}
		return getConfiguredCapacityValue('default');
	}

	function setCapacityMl(key, value) {
		var allowed = ['mouth', 'vagina', 'anus', 'default'];
		var target = allowed.indexOf(key) >= 0 ? key : 'default';
		var cap = clampCapacityMl(value);
		ensureOptions();
		var V = getVariables();
		if (V && V.options) {
			if (!V.options[OPTION_KEY] || typeof V.options[OPTION_KEY] !== 'object') V.options[OPTION_KEY] = {};
			if (!V.options[OPTION_KEY].capacityMl || typeof V.options[OPTION_KEY].capacityMl !== 'object') {
				V.options[OPTION_KEY].capacityMl = {};
			}
			V.options[OPTION_KEY].capacityMl[target] = cap;
			var mbStore = V.options.maplebirch && V.options.maplebirch[MB_OPTION_KEY];
			if (mbStore && typeof mbStore === 'object') {
				if (!mbStore.capacityMl || typeof mbStore.capacityMl !== 'object') mbStore.capacityMl = {};
				mbStore.capacityMl[target] = cap;
			}
		}
		if (!window.BodyLiquidPersistenceConfig.capacityMl || typeof window.BodyLiquidPersistenceConfig.capacityMl !== 'object') {
			window.BodyLiquidPersistenceConfig.capacityMl = {};
		}
		window.BodyLiquidPersistenceConfig.capacityMl[target] = cap;
		try {
			var state = ensureState();
			if (state) {
				projectAllToVanilla(state);
				refreshCounters();
			}
		} catch (e) { /* ignore projection refresh errors */ }
		return cap;
	}

	function getBooleanSetting(key) {
		var stores = getOptionStores();
		var candidates = [stores.mb, stores.own];
		for (var i = 0; i < candidates.length; i++) {
			if (candidates[i] && typeof candidates[i][key] === 'boolean') return candidates[i][key];
		}
		var cfg = window.BodyLiquidPersistenceConfig || {};
		return cfg[key] !== false;
	}

	function setBooleanSetting(key, value) {
		var flag = !!value;
		ensureOptions();
		var V = getVariables();
		if (V && V.options) {
			if (!V.options[OPTION_KEY] || typeof V.options[OPTION_KEY] !== 'object') V.options[OPTION_KEY] = {};
			V.options[OPTION_KEY][key] = flag;
			var mbStore = V.options.maplebirch && V.options.maplebirch[MB_OPTION_KEY];
			if (mbStore && typeof mbStore === 'object') mbStore[key] = flag;
		}
		window.BodyLiquidPersistenceConfig[key] = flag;
		return flag;
	}

	function getContextInjectionEnabled() {
		return getBooleanSetting('contextInjectionEnabled');
	}

	function getRandomInjectionEnabled() {
		return getBooleanSetting('randomInjectionEnabled');
	}

	function getWashNoticeEnabled() {
		return getBooleanSetting('washNoticeEnabled');
	}

	function getMlPerPoint(part) {
		return getCapacityMl(part) / 5;
	}

	/** Project canonical mL to vanilla 0-5 point scale (0 only when mL is 0). */
	function projectPoint(part, ml) {
		var amount = Number(ml);
		if (!Number.isFinite(amount) || amount <= 0) return 0;
		var perPoint = getMlPerPoint(part);
		var point = Math.ceil((amount - 1e-7) / perPoint);
		if (!Number.isFinite(point) || point < 1) point = 1;
		return clampPoint(Math.min(5, point));
	}

	function getNowSeconds() {
		var T = window.Time;
		if (T && T.date && typeof T.date.timeStamp === 'number') return T.date.timeStamp;
		var V = getVariables();
		if (V && typeof V.timeStamp === 'number') return V.timeStamp;
		return null;
	}

	// ── Options (decay speed) ─────────────────────────────────

	function getSeedDecayMlPerHour() {
		var cfg = window.BodyLiquidPersistenceConfig || {};
		return clampDecayMlPerHour(cfg.decayMlPerHour);
	}

	function migrateLegacyDecayValue(store) {
		if (!store || typeof store !== 'object') return false;
		if (Number.isFinite(Number(store.decayMlPerHour)) && Number(store.decayMlPerHour) > 0) return false;
		var legacy = Number(store.decayMinutesPerPoint);
		if (Number.isFinite(legacy) && legacy > 0) {
			store.decayMlPerHour = clampDecayMlPerHour(20 * 60 / legacy);
			return true;
		}
		return false;
	}

	function ensureOptionStoreShape(store, seedDecay, base) {
		if (!store || typeof store !== 'object') store = {};
		if (!migrateLegacyDecayValue(store)) {
			if (!(Number(store.decayMlPerHour) > 0)) {
				var baseDecay = base ? Number(base.decayMlPerHour) : NaN;
				store.decayMlPerHour = Number.isFinite(baseDecay) && baseDecay > 0
					? clampDecayMlPerHour(baseDecay)
					: clampDecayMlPerHour(seedDecay);
			}
		}
		if (!store.capacityMl || typeof store.capacityMl !== 'object') store.capacityMl = {};
		var cfgCaps = window.BodyLiquidPersistenceConfig.capacityMl || {};
		var capKeys = ['mouth', 'vagina', 'anus', 'default'];
		for (var i = 0; i < capKeys.length; i++) {
			var key = capKeys[i];
			if (Number.isFinite(Number(store.capacityMl[key])) && Number(store.capacityMl[key]) > 0) {
				store.capacityMl[key] = clampCapacityMl(store.capacityMl[key]);
				continue;
			}
			var baseVal = base && base.capacityMl ? Number(base.capacityMl[key]) : NaN;
			if (Number.isFinite(baseVal) && baseVal > 0) {
				store.capacityMl[key] = clampCapacityMl(baseVal);
				continue;
			}
			var cfgVal = Number(cfgCaps[key]);
			store.capacityMl[key] = Number.isFinite(cfgVal) && cfgVal > 0
				? clampCapacityMl(cfgVal)
				: (DEFAULT_CAPACITIES_ML[key] || DEFAULT_CAPACITY_ML);
		}
		if (!store.decayPointMultipliers || typeof store.decayPointMultipliers !== 'object') store.decayPointMultipliers = {};
		var cfgMults = window.BodyLiquidPersistenceConfig.decayPointMultipliers || {};
		var multKeys = ['5', '4', '3', '2', '1'];
		for (var mi = 0; mi < multKeys.length; mi++) {
			var mk = multKeys[mi];
			if (Number.isFinite(Number(store.decayPointMultipliers[mk])) && Number(store.decayPointMultipliers[mk]) > 0) {
				store.decayPointMultipliers[mk] = clampDecayPointMultiplier(store.decayPointMultipliers[mk]);
				continue;
			}
			var baseMult = base && base.decayPointMultipliers ? Number(base.decayPointMultipliers[mk]) : NaN;
			if (Number.isFinite(baseMult) && baseMult > 0) {
				store.decayPointMultipliers[mk] = clampDecayPointMultiplier(baseMult);
				continue;
			}
			var cfgMult = Number(cfgMults[mk]);
			store.decayPointMultipliers[mk] = Number.isFinite(cfgMult) && cfgMult > 0
				? clampDecayPointMultiplier(cfgMult)
				: DEFAULT_DECAY_POINT_MULTIPLIERS[mk];
		}
		if (typeof store.decayNoticeEnabled !== 'boolean') {
			store.decayNoticeEnabled = base && typeof base.decayNoticeEnabled === 'boolean'
				? base.decayNoticeEnabled
				: (window.BodyLiquidPersistenceConfig.decayNoticeEnabled !== false);
		}
		if (!Number.isFinite(Number(store.decayNoticeChance)) || Number(store.decayNoticeChance) < 0 || Number(store.decayNoticeChance) > 1) {
			var baseChance = base ? Number(base.decayNoticeChance) : NaN;
			var cfgChance = Number(window.BodyLiquidPersistenceConfig.decayNoticeChance);
			store.decayNoticeChance = Number.isFinite(baseChance) && baseChance >= 0 && baseChance <= 1
				? baseChance
				: (Number.isFinite(cfgChance) && cfgChance >= 0 && cfgChance <= 1 ? cfgChance : DEFAULT_DECAY_NOTICE_CHANCE);
		}
		if (typeof store.contextInjectionEnabled !== 'boolean') {
			store.contextInjectionEnabled = base && typeof base.contextInjectionEnabled === 'boolean'
				? base.contextInjectionEnabled
				: (window.BodyLiquidPersistenceConfig.contextInjectionEnabled !== false);
		}
		if (typeof store.randomInjectionEnabled !== 'boolean') {
			store.randomInjectionEnabled = base && typeof base.randomInjectionEnabled === 'boolean'
				? base.randomInjectionEnabled
				: (window.BodyLiquidPersistenceConfig.randomInjectionEnabled !== false);
		}
		if (typeof store.washNoticeEnabled !== 'boolean') {
			store.washNoticeEnabled = base && typeof base.washNoticeEnabled === 'boolean'
				? base.washNoticeEnabled
				: (window.BodyLiquidPersistenceConfig.washNoticeEnabled !== false);
		}
		return store;
	}

	function ensureOptions() {
		var V = getVariables();
		if (!V) return;
		if (!V.options || typeof V.options !== 'object') V.options = {};
		var seed = getSeedDecayMlPerHour();

		if (!V.options[OPTION_KEY] || typeof V.options[OPTION_KEY] !== 'object') {
			V.options[OPTION_KEY] = {};
		}
		ensureOptionStoreShape(V.options[OPTION_KEY], seed, null);

		var mb = window.maplebirch;
		var mbDefault = {
			decayMlPerHour: Number(V.options[OPTION_KEY].decayMlPerHour),
			decayPointMultipliers: Object.assign({}, V.options[OPTION_KEY].decayPointMultipliers),
			capacityMl: Object.assign({}, V.options[OPTION_KEY].capacityMl),
			contextInjectionEnabled: V.options[OPTION_KEY].contextInjectionEnabled,
			randomInjectionEnabled: V.options[OPTION_KEY].randomInjectionEnabled,
			washNoticeEnabled: V.options[OPTION_KEY].washNoticeEnabled,
			decayNoticeEnabled: V.options[OPTION_KEY].decayNoticeEnabled,
			decayNoticeChance: V.options[OPTION_KEY].decayNoticeChance
		};
		if (mb && mb.var && mb.var.options && typeof mb.var.options.define === 'function') {
			try {
				mb.var.options.define(MB_OPTION_KEY, mbDefault);
			} catch (e) { /* ignore define errors */ }
		}
		if (mb) {
			if (!V.options.maplebirch || typeof V.options.maplebirch !== 'object') {
				V.options.maplebirch = {};
			}
			var mbStore = V.options.maplebirch[MB_OPTION_KEY];
			if (!mbStore || typeof mbStore !== 'object') {
				mbStore = V.options.maplebirch[MB_OPTION_KEY] = {
					decayMlPerHour: mbDefault.decayMlPerHour,
					decayPointMultipliers: Object.assign({}, mbDefault.decayPointMultipliers),
					capacityMl: Object.assign({}, mbDefault.capacityMl),
					contextInjectionEnabled: mbDefault.contextInjectionEnabled,
					randomInjectionEnabled: mbDefault.randomInjectionEnabled,
					washNoticeEnabled: mbDefault.washNoticeEnabled,
					decayNoticeEnabled: mbDefault.decayNoticeEnabled,
					decayNoticeChance: mbDefault.decayNoticeChance
				};
			} else {
				ensureOptionStoreShape(mbStore, seed, null);
			}
		}
	}

	function getDecayMlPerHour() {
		var V = getVariables();
		if (V && V.options) {
			var mbStore = V.options.maplebirch && V.options.maplebirch[MB_OPTION_KEY];
			if (mbStore) {
				var mbVal = Number(mbStore.decayMlPerHour);
				if (Number.isFinite(mbVal) && mbVal > 0) return clampDecayMlPerHour(mbVal);
			}
			var own = V.options[OPTION_KEY];
			if (own) {
				var ownVal = Number(own.decayMlPerHour);
				if (Number.isFinite(ownVal) && ownVal > 0) return clampDecayMlPerHour(ownVal);
			}
		}
		return getSeedDecayMlPerHour();
	}

	function setDecayMlPerHour(value) {
		var rate = clampDecayMlPerHour(value);
		var V = getVariables();
		if (V) {
			if (!V.options || typeof V.options !== 'object') V.options = {};
			if (!V.options[OPTION_KEY] || typeof V.options[OPTION_KEY] !== 'object') {
				V.options[OPTION_KEY] = {};
			}
			V.options[OPTION_KEY].decayMlPerHour = rate;
			if (V.options.maplebirch && V.options.maplebirch[MB_OPTION_KEY]) {
				V.options.maplebirch[MB_OPTION_KEY].decayMlPerHour = rate;
			}
		}
		window.BodyLiquidPersistenceConfig.decayMlPerHour = rate;
		return rate;
	}

	function getDecayPointMultipliers() {
		var result = {};
		var stores = getOptionStores();
		var candidates = [stores.mb, stores.own];
		var cfg = window.BodyLiquidPersistenceConfig || {};
		var cfgMults = cfg.decayPointMultipliers || {};
		var stages = ['5', '4', '3', '2', '1'];
		for (var si = 0; si < stages.length; si++) {
			var stage = stages[si];
			var value = NaN;
			for (var ci = 0; ci < candidates.length; ci++) {
				var store = candidates[ci];
				if (store && store.decayPointMultipliers && typeof store.decayPointMultipliers === 'object') {
					var candidate = Number(store.decayPointMultipliers[stage]);
					if (Number.isFinite(candidate) && candidate > 0) {
						value = candidate;
						break;
					}
				}
			}
			if (!Number.isFinite(value) || value <= 0) {
				var cfgVal = Number(cfgMults[stage]);
				if (Number.isFinite(cfgVal) && cfgVal > 0) value = cfgVal;
			}
			if (!Number.isFinite(value) || value <= 0) value = Number(DEFAULT_DECAY_POINT_MULTIPLIERS[stage]);
			result[stage] = clampDecayPointMultiplier(value);
		}
		return result;
	}

	function getDecayPointMultiplier(stage) {
		var key = String(clampPoint(stage));
		if (key === '0') return 1;
		var mults = getDecayPointMultipliers();
		return mults[key] || 1;
	}

	function setDecayPointMultiplier(stage, value) {
		var key = String(clampPoint(stage));
		if (key === '0') return 1;
		var mult = clampDecayPointMultiplier(value);
		ensureOptions();
		var V = getVariables();
		if (V && V.options) {
			if (!V.options[OPTION_KEY] || typeof V.options[OPTION_KEY] !== 'object') V.options[OPTION_KEY] = {};
			if (!V.options[OPTION_KEY].decayPointMultipliers || typeof V.options[OPTION_KEY].decayPointMultipliers !== 'object') {
				V.options[OPTION_KEY].decayPointMultipliers = {};
			}
			V.options[OPTION_KEY].decayPointMultipliers[key] = mult;
			var mbStore = V.options.maplebirch && V.options.maplebirch[MB_OPTION_KEY];
			if (mbStore && typeof mbStore === 'object') {
				if (!mbStore.decayPointMultipliers || typeof mbStore.decayPointMultipliers !== 'object') {
					mbStore.decayPointMultipliers = {};
				}
				mbStore.decayPointMultipliers[key] = mult;
			}
		}
		if (!window.BodyLiquidPersistenceConfig.decayPointMultipliers || typeof window.BodyLiquidPersistenceConfig.decayPointMultipliers !== 'object') {
			window.BodyLiquidPersistenceConfig.decayPointMultipliers = {};
		}
		window.BodyLiquidPersistenceConfig.decayPointMultipliers[key] = mult;
		return mult;
	}

	function getDecayNoticeEnabled() {
		return getBooleanSetting('decayNoticeEnabled');
	}

	function getDecayNoticeChance() {
		var stores = getOptionStores();
		var candidates = [stores.mb, stores.own];
		for (var i = 0; i < candidates.length; i++) {
			var store = candidates[i];
			if (store && Number.isFinite(Number(store.decayNoticeChance)) && Number(store.decayNoticeChance) >= 0 && Number(store.decayNoticeChance) <= 1) {
				return clampChance(store.decayNoticeChance, DEFAULT_DECAY_NOTICE_CHANCE);
			}
		}
		var cfg = window.BodyLiquidPersistenceConfig || {};
		return clampChance(cfg.decayNoticeChance, DEFAULT_DECAY_NOTICE_CHANCE);
	}

	function setDecayNoticeChance(value) {
		var chance = clampChance(value, DEFAULT_DECAY_NOTICE_CHANCE);
		ensureOptions();
		var V = getVariables();
		if (V && V.options) {
			if (!V.options[OPTION_KEY] || typeof V.options[OPTION_KEY] !== 'object') V.options[OPTION_KEY] = {};
			V.options[OPTION_KEY].decayNoticeChance = chance;
			var mbStore = V.options.maplebirch && V.options.maplebirch[MB_OPTION_KEY];
			if (mbStore && typeof mbStore === 'object') mbStore.decayNoticeChance = chance;
		}
		window.BodyLiquidPersistenceConfig.decayNoticeChance = chance;
		return chance;
	}

	function getDecayNoticeCooldownMinutes() {
		var cfg = window.BodyLiquidPersistenceConfig || {};
		var minutes = Number(cfg.decayNoticeCooldownMinutes);
		if (!Number.isFinite(minutes) || minutes < 0) minutes = DEFAULT_DECAY_NOTICE_COOLDOWN_MINUTES;
		return Math.min(1440, minutes);
	}

	function getDecayNoticeStageValue(prop, defaults, stage) {
		var key = String(clampPoint(stage));
		var cfg = window.BodyLiquidPersistenceConfig || {};
		var map = cfg[prop];
		var value = map && typeof map === 'object' ? Number(map[key]) : NaN;
		if (!Number.isFinite(value)) value = Number(defaults[key]);
		if (!Number.isFinite(value)) return 0;
		if (prop === 'decayNoticeStressChanceByStage') return clampChance(value, Number(defaults[key]) || 0);
		return Math.max(0, Math.min(20, value));
	}

	// ── Canonical mL state ────────────────────────────────────

	function emptyStats(info) {
		var receivedMl = {};
		var decayedByPart = {};
		for (var i = 0; i < info.parts.length; i++) {
			var p = info.parts[i];
			receivedMl[p] = {};
			for (var j = 0; j < info.liquids.length; j++) {
				receivedMl[p][info.liquids[j]] = 0;
			}
			decayedByPart[p] = 0;
		}
		return {
			receivedMl: receivedMl,
			decayedByPart: decayedByPart,
			totalReceivedMl: 0,
			totalDecayedMl: 0
		};
	}

	function getVanillaPoint(V, info, part, liquid) {
		var bucket = V.player && V.player.bodyliquid && V.player.bodyliquid[part];
		if (!bucket) return 0;
		return clampPoint(bucket[liquid]);
	}

	function setVanillaPoint(V, part, liquid, point) {
		if (!V || !V.player || !V.player.bodyliquid) return;
		if (!V.player.bodyliquid[part] || typeof V.player.bodyliquid[part] !== 'object') {
			V.player.bodyliquid[part] = {};
		}
		V.player.bodyliquid[part][liquid] = clampPoint(point);
	}

	function ensureState() {
		var V = getVariables();
		if (!V || !V.player || !V.player.bodyliquid) return null;
		var info = getPartInfo();
		var now = getNowSeconds();
		var state = V[STATE_KEY];

		if (!state || typeof state !== 'object' || state.version !== STATE_VERSION) {
			state = {
				version: STATE_VERSION,
				ml: {},
				lastDecayTime: now === null ? 0 : now,
				lastDecayNoticeTime: 0,
				stats: emptyStats(info)
			};
			for (var i = 0; i < info.parts.length; i++) {
				var part = info.parts[i];
				state.ml[part] = {};
				var cap = getCapacityMl(part);
				for (var j = 0; j < info.liquids.length; j++) {
					var liquid = info.liquids[j];
					var point = getVanillaPoint(V, info, part, liquid);
					state.ml[part][liquid] = clampNumber(point * getMlPerPoint(part), 0, cap);
				}
			}
			V[STATE_KEY] = state;
			return state;
		}

		// Normalize missing keys (e.g. after game updates / config changes).
		if (!state.ml || typeof state.ml !== 'object') state.ml = {};
		if (!state.stats || typeof state.stats !== 'object') state.stats = emptyStats(info);
		if (!state.stats.receivedMl || typeof state.stats.receivedMl !== 'object') state.stats.receivedMl = {};
		if (!state.stats.decayedByPart || typeof state.stats.decayedByPart !== 'object') state.stats.decayedByPart = {};
		if (!Number.isFinite(Number(state.stats.totalReceivedMl))) state.stats.totalReceivedMl = 0;
		if (!Number.isFinite(Number(state.stats.totalDecayedMl))) state.stats.totalDecayedMl = 0;
		if (!Number.isFinite(Number(state.lastDecayTime))) state.lastDecayTime = now === null ? 0 : now;
		if (!Number.isFinite(Number(state.lastDecayNoticeTime))) state.lastDecayNoticeTime = 0;

		for (var pi = 0; pi < info.parts.length; pi++) {
			var p = info.parts[pi];
			if (!state.ml[p] || typeof state.ml[p] !== 'object') {
				state.ml[p] = {};
				for (var pl = 0; pl < info.liquids.length; pl++) {
					var lq = info.liquids[pl];
					state.ml[p][lq] = clampNumber(getVanillaPoint(V, info, p, lq) * getMlPerPoint(p), 0, getCapacityMl(p));
				}
			}
			if (!state.stats.receivedMl[p] || typeof state.stats.receivedMl[p] !== 'object') {
				state.stats.receivedMl[p] = {};
			}
			if (!Number.isFinite(Number(state.stats.decayedByPart[p]))) state.stats.decayedByPart[p] = 0;
			var capacity = getCapacityMl(p);
			for (var li = 0; li < info.liquids.length; li++) {
				var liquid = info.liquids[li];
				var cur = Number(state.ml[p][liquid]);
				if (!Number.isFinite(cur) || cur < 0) cur = 0;
				if (cur > capacity) cur = capacity;
				state.ml[p][liquid] = cur;
				var rec = Number(state.stats.receivedMl[p][liquid]);
				state.stats.receivedMl[p][liquid] = Number.isFinite(rec) && rec > 0 ? rec : 0;
			}
		}
		return state;
	}

	function recordReceived(state, part, liquid, addedMl) {
		if (!state || !state.stats || !(addedMl > 0)) return;
		if (!state.stats.receivedMl[part] || typeof state.stats.receivedMl[part] !== 'object') {
			state.stats.receivedMl[part] = {};
		}
		var cur = Number(state.stats.receivedMl[part][liquid]);
		state.stats.receivedMl[part][liquid] = (Number.isFinite(cur) && cur > 0 ? cur : 0) + addedMl;
		var total = Number(state.stats.totalReceivedMl);
		state.stats.totalReceivedMl = (Number.isFinite(total) && total > 0 ? total : 0) + addedMl;
	}

	// ── Donor differentiation + injection randomization ───────

	function getActiveNpcs() {
		var V = getVariables();
		var list = V && Array.isArray(V.NPCList) ? V.NPCList : [];
		var active = [];
		for (var i = 0; i < list.length; i++) {
			var npc = list[i];
			if (!npc || !npc.type) continue;
			var act = npc.active;
			if (act === undefined || act === null || act === false || act === 0 || act === '0') continue;
			if (npc.stance === 'defeated') continue;
			active.push(npc);
		}
		return active;
	}

	function getDonorContext() {
		var active = getActiveNpcs();
		var cfg = window.BodyLiquidPersistenceConfig || {};
		var speciesFactors = cfg.speciesMlFactors || {};
		var sizeFactors = cfg.sizeMlFactors || {};
		var ejaculateMap = cfg.speciesEjaculateMl || {};
		var speciesSum = 0;
		var speciesCount = 0;
		var sizeSum = 0;
		var sizeCount = 0;
		var ejaculateSum = 0;
		var ejaculateCount = 0;
		var penised = [];
		for (var a = 0; a < active.length; a++) {
			var pa = Number(active[a].penissize);
			if (Number.isFinite(pa) && pa > 0) penised.push(active[a]);
		}
		var semenDonors = penised.length ? penised : active;
		for (var i = 0; i < active.length; i++) {
			var npc = active[i];
			var type = String(npc.type).toLowerCase();
			var speciesFactor = Number(speciesFactors[type]);
			if (!Number.isFinite(speciesFactor) || speciesFactor <= 0) speciesFactor = 1;
			speciesSum += speciesFactor;
			speciesCount++;

			var penisSize = Number(npc.penissize);
			if (Number.isFinite(penisSize) && penisSize > 0) {
				var sizeFactor = Number(sizeFactors[String(penisSize)]);
				if (!Number.isFinite(sizeFactor) || sizeFactor <= 0) {
					sizeFactor = penisSize > 6 ? 2 + (penisSize - 6) * 0.35 : 1;
				}
				sizeSum += sizeFactor;
				sizeCount++;
			}
		}
		for (var s = 0; s < semenDonors.length; s++) {
			var donType = String(semenDonors[s].type).toLowerCase();
			var ejMl = Number(ejaculateMap[donType]);
			if (!Number.isFinite(ejMl) || ejMl <= 0) ejMl = Number(DEFAULT_SPECIES_EJACULATE_ML.human);
			ejaculateSum += ejMl;
			ejaculateCount++;
		}
		return {
			activeCount: active.length,
			speciesFactor: speciesCount > 0 ? speciesSum / speciesCount : 1,
			sizeFactor: sizeCount > 0 ? sizeSum / sizeCount : 1,
			speciesEjaculateMl: ejaculateCount > 0
				? ejaculateSum / ejaculateCount
				: Number(DEFAULT_SPECIES_EJACULATE_ML.human)
		};
	}

	function getInjectionRandomRoll() {
		var cfg = window.BodyLiquidPersistenceConfig || {};
		var min = Number(cfg.injectionRandomMin);
		var max = Number(cfg.injectionRandomMax);
		if (!Number.isFinite(min) || min <= 0) min = 0.75;
		if (!Number.isFinite(max) || max < min) max = 1.25;
		return min + Math.random() * (max - min);
	}

	function beginVanillaChangeBatch() {
		injectionBatchStack.push({ donor: null, roll: null });
	}

	function endVanillaChangeBatch() {
		if (injectionBatchStack.length) injectionBatchStack.pop();
	}

	function prepareInjectionBatch() {
		var batch = injectionBatchStack.length
			? injectionBatchStack[injectionBatchStack.length - 1]
			: { donor: null, roll: null };
		var contextEnabled = getContextInjectionEnabled();
		var randomEnabled = getRandomInjectionEnabled();
		if (contextEnabled && !batch.donor) {
			batch.donor = getDonorContext();
		}
		if (randomEnabled && batch.roll === null) {
			batch.roll = getInjectionRandomRoll();
		}
		return {
			contextEnabled: contextEnabled,
			donor: contextEnabled ? batch.donor : null,
			roll: randomEnabled && batch.roll !== null ? batch.roll : 1
		};
	}

	/**
	 * Convert a positive vanilla bodyliquid point increase into added mL.
	 * - semen + context enabled: realistic species ejaculate mL × size factor × roll
	 * - other liquids or context disabled: per-point mL × species factor × roll
	 */
	function getInjectionAddedMl(part, liquid, amt) {
		var perPoint = getMlPerPoint(part);
		var info = prepareInjectionBatch();
		if (liquid === 'semen') {
			if (info.contextEnabled) {
				var baseMl = info.donor && Number.isFinite(info.donor.speciesEjaculateMl) && info.donor.speciesEjaculateMl > 0
					? info.donor.speciesEjaculateMl
					: Number(DEFAULT_SPECIES_EJACULATE_ML.human);
				var size = info.donor && Number.isFinite(info.donor.sizeFactor) && info.donor.sizeFactor > 0
					? info.donor.sizeFactor
					: 1;
				return Math.max(0, amt * baseMl * size * info.roll);
			}
			return Math.max(0, amt * perPoint * info.roll);
		}
		var species = info.contextEnabled && info.donor ? info.donor.speciesFactor : 1;
		var multiplier = species * info.roll;
		if (!Number.isFinite(multiplier) || multiplier <= 0) multiplier = 1;
		multiplier = Math.max(0.05, Math.min(6, multiplier));
		return Math.max(0, amt * perPoint * multiplier);
	}

	/**
	 * Decay a part's total internal mL over elapsedSec using stage-dependent
	 * multipliers. Stage is derived from the pre-decay projection (5 fastest,
	 * 1 slowest); when a long interval crosses point thresholds, decay is
	 * integrated piecewise stage by stage so faster high stages do not apply
	 * to the low-stage tail.
	 */
	function computeStageDecayToTime(part, totalMl, elapsedSec) {
		var total = Number(totalMl) || 0;
		var remaining = Number(elapsedSec) || 0;
		var stageBefore = projectPoint(part, total);
		var basePerSec = getDecayMlPerHour() / 3600;
		var current = total;
		var guard = 0;
		while (remaining > 1e-9 && current > 1e-9 && guard < 12) {
			guard++;
			var stage = projectPoint(part, current);
			if (stage <= 0) break;
			var rate = basePerSec * getDecayPointMultiplier(stage);
			if (!(rate > 0)) break;
			var lower = stage > 1 ? (stage - 1) * getMlPerPoint(part) : 0;
			var span = current - lower;
			if (span <= 1e-9) {
				current = lower;
				if (current <= 1e-9) { current = 0; break; }
				continue;
			}
			var timeToBoundary = span / rate;
			if (timeToBoundary <= remaining + 1e-9) {
				current = lower;
				remaining -= timeToBoundary;
				if (current <= 1e-9) { current = 0; break; }
			} else {
				current -= remaining * rate;
				remaining = 0;
			}
		}
		if (current < 1e-6) current = 0;
		return {
			total: Math.max(0, current),
			stageBefore: stageBefore,
			stageAfter: projectPoint(part, current)
		};
	}

	/**
	 * Mutate canonical state: decay each internal part's total internal mL
	 * by elapsed time using stage-dependent rates, proportional across liquid
	 * types. Returns { changed, events } where events describe each part that
	 * actually decayed. Does NOT write vanilla points.
	 */
	function decayStateTo(state, now) {
		var result = { changed: false, events: [] };
		if (!state || now === null) return result;
		var last = Number(state.lastDecayTime);
		if (!Number.isFinite(last)) {
			state.lastDecayTime = now;
			return result;
		}
		if (now < last) {
			state.lastDecayTime = now;
			return result;
		}
		var elapsedSec = now - last;
		if (elapsedSec <= 0) return result;
		state.lastDecayTime = now;

		var info = getPartInfo();
		for (var i = 0; i < info.inner.length; i++) {
			var part = info.inner[i];
			var pools = state.ml[part];
			if (!pools) continue;
			var total = 0;
			for (var j = 0; j < info.liquids.length; j++) {
				var val = Number(pools[info.liquids[j]]);
				if (Number.isFinite(val) && val > 0) total += val;
			}
			if (!(total > 0)) continue;

			var decayed = computeStageDecayToTime(part, total, elapsedSec);
			var actual = total - decayed.total;
			if (!(actual > 1e-9)) continue;
			if (decayed.total <= 1e-6) {
				for (var j2 = 0; j2 < info.liquids.length; j2++) {
					pools[info.liquids[j2]] = 0;
				}
			} else {
				var factor = decayed.total / total;
				for (var j3 = 0; j3 < info.liquids.length; j3++) {
					var lq = info.liquids[j3];
					var next = (Number(pools[lq]) || 0) * factor;
					if (next < 1e-6) next = 0;
					pools[lq] = next;
				}
			}
			state.stats.decayedByPart[part] = (Number(state.stats.decayedByPart[part]) || 0) + actual;
			state.stats.totalDecayedMl = (Number(state.stats.totalDecayedMl) || 0) + actual;
			result.changed = true;
			result.events.push({
				part: part,
				stage: decayed.stageBefore,
				stageAfter: decayed.stageAfter,
				beforeMl: total,
				afterMl: decayed.total,
				decayedMl: actual
			});
		}
		return result;
	}

	// ── Decay notices (bilingual, stage-specific, optional stress) ──

	var pendingDecayNotices = [];
	var decayNoticeFlushScheduled = false;

	function applyStressUnits(units) {
		var V = getVariables();
		if (!V) return 0;
		var amt = Number(units);
		if (!Number.isFinite(amt) || amt <= 0) return 0;
		var drunk = Number(V.drunk) || 0;
		var mod = drunk <= 0
			? 40
			: 30 - Math.min(4, Math.max(0, Math.floor(drunk / 120))) * 5;
		var before = Number(V.stress) || 0;
		var max = Number(V.stressmax);
		if (!Number.isFinite(max) || max <= 0) max = 10000;
		var next = Math.max(0, Math.min(max, before + amt * mod));
		V.stress = next;
		return next - before;
	}

	function evaluateDecayNotices(events, state, now) {
		if (!getDecayNoticeEnabled()) return;
		if (!events || !events.length) return;
		var targetParts = ['vagina', 'anus', 'mouth'];
		var candidates = [];
		for (var i = 0; i < events.length; i++) {
			var ev = events[i];
			if (targetParts.indexOf(ev.part) < 0) continue;
			if (!(ev.decayedMl > 0.0001) || !(ev.stage >= 1)) continue;
			candidates.push(ev);
		}
		if (!candidates.length) return;

		var nowSec = Number(now);
		if (!Number.isFinite(nowSec)) return;
		var cooldownSec = getDecayNoticeCooldownMinutes() * 60;
		var lastNotice = state ? Number(state.lastDecayNoticeTime) || 0 : 0;
		if (cooldownSec > 0 && lastNotice > 0 && nowSec >= lastNotice && nowSec - lastNotice < cooldownSec) {
			return;
		}

		var chance = getDecayNoticeChance();
		if (!(chance > 0)) return;
		if (chance < 1 && Math.random() >= chance) return;

		var chosen = candidates[0];
		for (var c = 1; c < candidates.length; c++) {
			var cur = candidates[c];
			if (cur.stage > chosen.stage || (cur.stage === chosen.stage && cur.decayedMl > chosen.decayedMl)) {
				chosen = cur;
			}
		}
		if (state) state.lastDecayNoticeTime = nowSec;

		var lang = resolveWashNoticeLanguage();
		var text = getDecayNoticeText(chosen.part, chosen.stage, lang);
		var stressUnits = 0;
		var stressApplied = 0;
		var stressChance = getDecayNoticeStageValue(
			'decayNoticeStressChanceByStage',
			DEFAULT_DECAY_NOTICE_STRESS_CHANCE,
			chosen.stage
		);
		if (stressChance > 0 && Math.random() < stressChance) {
			stressUnits = getDecayNoticeStageValue(
				'decayNoticeStressByStage',
				DEFAULT_DECAY_NOTICE_STRESS_UNITS,
				chosen.stage
			);
			stressApplied = applyStressUnits(stressUnits);
		}

		pendingDecayNotices.push({
			text: text,
			language: lang,
			part: chosen.part,
			stage: chosen.stage,
			stageAfter: chosen.stageAfter,
			decayedMl: chosen.decayedMl,
			stressUnits: stressUnits,
			stressApplied: stressApplied
		});
		scheduleDecayNoticeFlush();
	}

	function flushDecayNotices() {
		if (!pendingDecayNotices.length) {
			decayNoticeFlushScheduled = false;
			return;
		}
		var doc = window.document;
		if (!doc || typeof doc.querySelectorAll !== 'function') {
			decayNoticeFlushScheduled = false;
			return;
		}
		var passages = doc.querySelectorAll('#passages .passage');
		var container = passages && passages.length ? passages[passages.length - 1] : null;
		if (!container) {
			decayNoticeFlushScheduled = false;
			return;
		}
		var body = (typeof container.querySelector === 'function' && container.querySelector('.body')) || container;
		var batch = pendingDecayNotices.splice(0, pendingDecayNotices.length);
		for (var i = 0; i < batch.length; i++) {
			var notice = batch[i];
			var div = doc.createElement('div');
			div.className = 'blp-decay-notice';
			var span = doc.createElement('span');
			span.className = 'lewd';
			span.textContent = notice.text;
			div.appendChild(span);
			if (typeof body.appendChild === 'function') body.appendChild(div);
		}
		decayNoticeFlushScheduled = false;
		if (pendingDecayNotices.length) scheduleDecayNoticeFlush();
	}

	function scheduleDecayNoticeFlush() {
		if (decayNoticeFlushScheduled || !pendingDecayNotices.length) return;
		decayNoticeFlushScheduled = true;
		try {
			window.setTimeout(flushDecayNotices, 0);
			window.setTimeout(flushDecayNotices, 80);
		} catch (e) {
			decayNoticeFlushScheduled = false;
		}
	}

	function projectAllToVanilla(state) {
		var V = getVariables();
		if (!V || !V.player || !V.player.bodyliquid || !state) return false;
		var info = getPartInfo();
		var changed = false;
		for (var i = 0; i < info.parts.length; i++) {
			var part = info.parts[i];
			var pools = state.ml[part];
			if (!pools) continue;
			for (var j = 0; j < info.liquids.length; j++) {
				var liquid = info.liquids[j];
				var point = projectPoint(part, pools[liquid]);
				var current = getVanillaPoint(V, info, part, liquid);
				if (current !== point) {
					setVanillaPoint(V, part, liquid, point);
					changed = true;
				}
			}
		}
		return changed;
	}

	function refreshCounters() {
		try {
			if (typeof window.goocount === 'function') {
				window.goocount();
				return;
			}
		} catch (e) { /* ignore */ }
		try {
			if (typeof window.wikifier === 'function') window.wikifier('goocount');
		} catch (e) { /* ignore counter refresh errors */ }
	}

	/** Decay internal mL to the current in-game time and update vanilla points. */
	function applyDecayToNow() {
		ensureOptions();
		var state = ensureState();
		if (!state) return false;
		var now = getNowSeconds();
		if (now === null) return false;
		var decayed = decayStateTo(state, now);
		var changed = decayed.changed;
		if (changed) {
			evaluateDecayNotices(decayed.events, state, now);
			projectAllToVanilla(state);
			refreshCounters();
		}
		return changed;
	}

	/**
	 * Reconcile direct writes to $player.bodyliquid (outside <<bodyliquid>>)
	 * and apply elapsed-time decay. Called on passage init/end.
	 */
	function reconcileFromVanilla() {
		ensureOptions();
		var V = getVariables();
		if (!V || !V.player || !V.player.bodyliquid) return;
		var state = ensureState();
		if (!state) return;
		var info = getPartInfo();

		// Snapshot raw vanilla points and pre-decay expectations BEFORE decaying.
		var raw = {};
		var expectedBefore = {};
		for (var i = 0; i < info.parts.length; i++) {
			var part = info.parts[i];
			raw[part] = {};
			expectedBefore[part] = {};
			for (var j = 0; j < info.liquids.length; j++) {
				var liquid = info.liquids[j];
				raw[part][liquid] = getVanillaPoint(V, info, part, liquid);
				expectedBefore[part][liquid] = projectPoint(part, state.ml[part] ? state.ml[part][liquid] : 0);
			}
		}

		var now = getNowSeconds();
		var decayed = decayStateTo(state, now);
		var changed = decayed.changed;
		if (changed) evaluateDecayNotices(decayed.events, state, now);

		for (var pi = 0; pi < info.parts.length; pi++) {
			var p = info.parts[pi];
			for (var li = 0; li < info.liquids.length; li++) {
				var lq = info.liquids[li];
				var delta = raw[p][lq] - expectedBefore[p][lq];
				if (delta !== 0) {
					var perPoint = getMlPerPoint(p);
					var cur = Number(state.ml[p][lq]) || 0;
					if (delta > 0) {
						var addedMl = delta * perPoint;
						state.ml[p][lq] = Math.min(getCapacityMl(p), cur + addedMl);
						recordReceived(state, p, lq, addedMl);
					} else {
						var removedMl = (-delta) * perPoint;
						state.ml[p][lq] = Math.max(0, cur - removedMl);
					}
					changed = true;
				}
			}
		}

		var projectedChanged = projectAllToVanilla(state);
		if (changed || projectedChanged) refreshCounters();
	}

	/**
	 * Entry point used by the overridden <<bodyliquid>> widget.
	 * `amount` is in vanilla point units (positive adds, negative removes).
	 */
	function applyVanillaBodyLiquidChange(part, liquid, amount) {
		var V = getVariables();
		if (!V || !V.player || !V.player.bodyliquid) return;
		var info = getPartInfo();
		var amt = Number(amount);
		if (!Number.isFinite(amt)) return;

		if (info.parts.indexOf(part) < 0 || info.liquids.indexOf(liquid) < 0) {
			// Unknown part/liquid: keep vanilla behaviour.
			var fallback = clampPoint(getVanillaPoint(V, info, part, liquid) + amt);
			setVanillaPoint(V, part, liquid, fallback);
			return;
		}

		ensureOptions();
		var state = ensureState();
		if (!state) {
			setVanillaPoint(V, part, liquid, clampPoint(getVanillaPoint(V, info, part, liquid) + amt));
			return;
		}

		// Decay old contents to "now" first, so new additions are not decayed
		// for time that elapsed before they were added.
		applyDecayToNow();
		state = ensureState();
		if (!state) return;

		var perPoint = getMlPerPoint(part);
		var capacity = getCapacityMl(part);
		var cur = Number(state.ml[part][liquid]) || 0;
		if (amt > 0) {
			var addedMl = getInjectionAddedMl(part, liquid, amt);
			recordReceived(state, part, liquid, addedMl);
			state.ml[part][liquid] = Math.min(capacity, cur + addedMl);
		} else if (amt < 0) {
			var removedMl = (-amt) * perPoint;
			state.ml[part][liquid] = Math.max(0, cur - removedMl);
		}
		setVanillaPoint(V, part, liquid, projectPoint(part, state.ml[part][liquid]));
	}

	function getCurrentPassageName() {
		try {
			return window.SugarCube && window.SugarCube.State && window.SugarCube.State.passage;
		} catch (e) {
			return '';
		}
	}

	// Snapshot/restore internal canonical mL around specific story passages
	// that still call <<bodyliquid "clear">> right after a water wash.
	function snapshotInnerState() {
		var state = ensureState();
		if (!state) return null;
		var info = getPartInfo();
		var snap = {};
		for (var i = 0; i < info.inner.length; i++) {
			var part = info.inner[i];
			snap[part] = {};
			for (var j = 0; j < info.liquids.length; j++) {
				var lq = info.liquids[j];
				snap[part][lq] = Number(state.ml[part] && state.ml[part][lq]) || 0;
			}
		}
		return snap;
	}

	function restoreInnerState(snap) {
		if (!snap) return false;
		var state = ensureState();
		if (!state) return false;
		var info = getPartInfo();
		for (var i = 0; i < info.inner.length; i++) {
			var part = info.inner[i];
			if (!snap[part]) continue;
			if (!state.ml[part]) state.ml[part] = {};
			for (var j = 0; j < info.liquids.length; j++) {
				var lq = info.liquids[j];
				if (snap[part][lq] !== undefined) state.ml[part][lq] = snap[part][lq];
			}
		}
		projectAllToVanilla(state);
		refreshCounters();
		return true;
	}

	// ── Statistics ────────────────────────────────────────────

	function sumPools(pools, liquids) {
		var total = 0;
		for (var i = 0; i < liquids.length; i++) {
			var v = Number(pools ? pools[liquids[i]] : 0);
			if (Number.isFinite(v) && v > 0) total += v;
		}
		return total;
	}

	function formatMl(n) {
		var v = Number(n) || 0;
		if (Math.abs(v) < 0.05) v = 0;
		return (Math.round(v * 10) / 10).toString();
	}

	function getStats() {
		var V = getVariables();
		if (!V || !V.player || !V.player.bodyliquid) return null;
		var state = ensureState();
		if (!state) return null;
		var info = getPartInfo();
		var result = {
			version: STATE_VERSION,
			decayMlPerHour: getDecayMlPerHour(),
			decayPointMultipliers: getDecayPointMultipliers(),
			capacitiesMl: {},
			mlPerLiquid: {},
			currentMlByPart: {},
			receivedMlByPart: {},
			receivedByLiquid: {},
			currentInternalMl: 0,
			currentExternalMl: 0,
			internalReceivedMl: 0,
			externalReceivedMl: 0,
			totalReceivedMl: state.stats.totalReceivedMl || 0,
			totalDecayedMl: state.stats.totalDecayedMl || 0,
			decayedByPart: {}
		};
		for (var i = 0; i < info.parts.length; i++) {
			var part = info.parts[i];
			var isInternal = info.inner.indexOf(part) >= 0;
			result.capacitiesMl[part] = getCapacityMl(part);
			result.mlPerLiquid[part] = {};
			var current = sumPools(state.ml[part], info.liquids);
			var received = sumPools(state.stats.receivedMl[part], info.liquids);
			result.currentMlByPart[part] = current;
			result.receivedMlByPart[part] = received;
			result.decayedByPart[part] = Number(state.stats.decayedByPart[part]) || 0;
			for (var j = 0; j < info.liquids.length; j++) {
				var lq = info.liquids[j];
				result.mlPerLiquid[part][lq] = Number(state.ml[part][lq]) || 0;
			}
			if (isInternal) {
				result.currentInternalMl += current;
				result.internalReceivedMl += received;
			} else {
				result.currentExternalMl += current;
				result.externalReceivedMl += received;
			}
		}
		return result;
	}

	function getInternalResidue() {
		var V = getVariables();
		if (!V || !V.player || !V.player.bodyliquid) return { totalMl: 0, parts: [] };
		var state = ensureState();
		if (!state) return { totalMl: 0, parts: [] };
		var info = getPartInfo();
		var ordered = ['vagina', 'anus', 'mouth'];
		var parts = [];
		var total = 0;
		for (var oi = 0; oi < ordered.length; oi++) {
			var part = ordered[oi];
			if (info.inner.indexOf(part) < 0) continue;
			var ml = sumPools(state.ml[part], info.liquids);
			if (!(ml > 0.05)) continue;
			var liquids = {};
			for (var li = 0; li < info.liquids.length; li++) {
				var lq = info.liquids[li];
				var val = Number(state.ml[part] && state.ml[part][lq]) || 0;
				if (val > 0.05) liquids[lq] = val;
			}
			parts.push({
				part: part,
				name: PART_NAMES_ZH[part] || part,
				ml: ml,
				liquids: liquids
			});
			total += ml;
		}
		return { totalMl: total, parts: parts };
	}

	var lastWashNoticeKey = null;

	function detectPassageChinese() {
		try {
			var doc = window.document;
			if (doc && typeof doc.querySelectorAll === 'function') {
				var nodes = doc.querySelectorAll('#passages .passage, #passages, .passage');
				var sample = '';
				for (var i = 0; i < nodes.length && sample.length < 4000; i++) {
					var el = nodes[i];
					var t = el.innerText || el.textContent || '';
					if (t) sample += t.slice(0, 2000);
				}
				var cjk = sample.match(/[\u4e00-\u9fff]/g);
				if (cjk && cjk.length >= 6) return true;
			}
		} catch (e) { /* ignore */ }
		try {
			var htmlLang = (window.document && window.document.documentElement && window.document.documentElement.lang) || '';
			if (/^zh/i.test(htmlLang)) return true;
		} catch (e2) { /* ignore */ }
		var V = getVariables();
		var optLang = (V && V.options && (V.options.language || V.options.lang)) || '';
		if (/^zh/i.test(String(optLang))) return true;
		return false;
	}

	function resolveWashNoticeLanguage() {
		var cfg = window.BodyLiquidPersistenceConfig || {};
		var pref = String(cfg.washNoticeLanguage || 'auto').toLowerCase();
		if (pref === 'zh' || pref === 'cn' || pref === 'chinese') return 'zh';
		if (pref === 'en' || pref === 'english') return 'en';
		return detectPassageChinese() ? 'zh' : 'en';
	}

	function pickRandom(list) {
		return list[Math.floor(Math.random() * list.length)];
	}

	var DECAY_NOTICE_TEXTS = {
		zh: {
			vagina: {
				'5': [
					'阴道里积得满满的液体正沿着内壁缓慢渗漏，每动一下都能感觉到那份湿滑在明显减少。',
					'体内深处那股沉甸甸的充盈感正在消退，浓稠的液体一点点向外流散。'
				],
				'4': [
					'阴道里的液体正在慢慢变少，深处仍残留着沉甸甸的湿意。',
					'你能感觉到体内的湿滑正一点点退去，却还远没有干透。'
				],
				'3': [
					'残留在阴道里的液体又淡了一些，只剩下持续而暧昧的湿润感。',
					'身体深处那份充盈已经不那么明显，液体还在缓慢消退。'
				],
				'2': [
					'阴道深处只剩薄薄一层湿意，正随着时间一点点变淡。',
					'那种黏滑的感觉已经所剩不多，偶尔还能察觉到一点残留。'
				],
				'1': [
					'阴道里几乎感觉不到什么了，只剩最后一点微凉的潮湿正在消散。',
					'残留在最深处的液体已非常稀薄，很快就要彻底消失了。'
				]
			},
			anus: {
				'5': [
					'后穴深处积存的液体正缓慢向外渗流，饱胀感随着时间一点点减轻。',
					'你能感觉到肛门里的充盈正在退去，黏稠的液体慢慢向外淌。'
				],
				'4': [
					'后穴里的液体正在减少，深处还留着明显的滑腻与沉重感。',
					'随着时间过去，肛门里的湿胀感慢慢变轻，却仍然清晰可觉。'
				],
				'3': [
					'残留在后穴里的液体又消退了一些，只留下隐约的黏滑感。',
					'肛门深处那份充盈已淡了不少，液体还在不紧不慢地减少。'
				],
				'2': [
					'后穴里只剩少量湿滑的残留，感觉正在一点点淡去。',
					'你偶尔还能察觉到肛门里微弱的黏腻，但已经所剩无几。'
				],
				'1': [
					'后穴深处几乎要感觉不到残留了，只有最后一丝湿意还在消退。',
					'肛门里那点微弱的滑腻正慢慢散去，很快便会彻底消失。'
				]
			},
			mouth: {
				'5': [
					'口腔里还残留着不少黏稠的液体，正随着吞咽一点点变少。',
					'喉咙深处那股浓稠的滑腻感仍很明显，但已经在缓慢消退。'
				],
				'4': [
					'嘴里的黏滑感正在减轻，舌根处还留着明显的残留。',
					'你能感觉到口腔里的东西正慢慢变淡，却还没有完全散去。'
				],
				'3': [
					'残留在口腔里的味道又淡了一些，只剩若有若无的黏腻。',
					'嘴里的滑腻感已经不那么明显，正随着时间慢慢消退。'
				],
				'2': [
					'口腔里只剩薄薄一层黏滑，味道也变得很淡了。',
					'舌根处偶尔还能尝到一点残留，正在慢慢淡去。'
				],
				'1': [
					'嘴里几乎已经没有味道了，只剩最后一丝滑腻即将消失。',
					'残留在口腔最深处的感觉变得极淡，很快就要彻底散去。'
				]
			},
			fallback: {
				'1': ['残留在体内的液体正随着时间慢慢减少。']
			}
		},
		en: {
			vagina: {
				'5': [
					'The fluid filling your vagina is slowly seeping out, and every movement makes its slick fullness noticeably lighter.',
					'The heavy fullness deep inside is fading as the thick fluid gradually drains away.'
				],
				'4': [
					'The fluid inside your vagina is slowly diminishing, though a heavy wetness still lingers deep within.',
					'You can feel the slickness inside receding bit by bit, though you are far from dry.'
				],
				'3': [
					'The fluid left in your vagina has thinned further, leaving only a steady, ambiguous wetness.',
					'That deep fullness is no longer so pronounced as the fluid continues to fade.'
				],
				'2': [
					'Only a thin trace of moisture remains deep in your vagina, fading little by little with time.',
					'That slick sensation has mostly diminished, though you can still catch a faint remnant now and then.'
				],
				'1': [
					'You can barely feel anything inside your vagina now—only the last cool trace of dampness is disappearing.',
					'The fluid deep inside has become so faint that it will soon be gone entirely.'
				]
			},
			anus: {
				'5': [
					'The fluid pooled deep in your rear is slowly seeping out, and the swollen fullness eases with every passing moment.',
					'You can feel the fullness in your anus receding as the thick fluid gradually drains away.'
				],
				'4': [
					'The fluid in your rear is diminishing, though a distinct slick heaviness remains deep inside.',
					'As time passes, the wet pressure in your anus grows lighter, though it is still clearly noticeable.'
				],
				'3': [
					'The fluid left in your rear has receded further, leaving only a faint slickness.',
					'The fullness deep in your anus has faded considerably, and the fluid continues to dwindle.'
				],
				'2': [
					'Only a little slick residue remains in your rear, its presence fading bit by bit.',
					'You occasionally notice a faint stickiness in your anus, but almost nothing is left.'
				],
				'1': [
					'You can barely feel any residue deep in your rear—only the last trace of dampness is fading.',
					'That faint slickness in your anus is slowly dispersing and will soon vanish completely.'
				]
			},
			mouth: {
				'5': [
					'Quite a lot of thick fluid still clings inside your mouth, thinning little by little as you swallow.',
					'The thick slickness at the back of your throat is still obvious, but it is slowly fading.'
				],
				'4': [
					'The slickness in your mouth is easing, though a clear remnant still lingers at the base of your tongue.',
					'You can feel the residue inside your mouth growing fainter, though it has not yet dissolved completely.'
				],
				'3': [
					'The taste left in your mouth has faded further, leaving only a vague stickiness.',
					'The slickness in your mouth is no longer so noticeable as it slowly fades with time.'
				],
				'2': [
					'Only a thin film of slickness remains in your mouth, and the taste has grown very faint.',
					'You can still catch a trace of residue at the base of your tongue now and then, slowly fading away.'
				],
				'1': [
					'There is almost no taste left in your mouth—only the last hint of slickness is about to disappear.',
					'The sensation deep in your mouth has become extremely faint and will soon be gone entirely.'
				]
			},
			fallback: {
				'1': ['The fluid left inside you is slowly diminishing with time.']
			}
		}
	};

	function getDecayNoticeText(part, stage, lang) {
		var s = Math.max(1, Math.min(5, Math.round(Number(stage) || 1)));
		var langKey = lang === 'zh' ? 'zh' : 'en';
		var bank = DECAY_NOTICE_TEXTS[langKey] || DECAY_NOTICE_TEXTS.en;
		var partBank = bank[part] || bank.fallback;
		var list = partBank[String(s)] || partBank['1'] || bank.fallback['1'];
		return pickRandom(list);
	}

	function getPassageNoticeKey() {
		var SC = window.SugarCube;
		var turns = SC && SC.State && typeof SC.State.turns === 'number' ? SC.State.turns : '';
		return getCurrentPassageName() + '|' + turns;
	}

	function getWashNotice() {
		if (!getWashNoticeEnabled()) return null;
		var residue = getInternalResidue();
		if (!residue || !(residue.totalMl > 0.05) || !residue.parts.length) return null;

		// At most one wash notice per passage turn (wash widgets may run twice in
		// one scene/link); navigating to another visit/passage can trigger again.
		var key = getPassageNoticeKey();
		if (key && key === lastWashNoticeKey) return null;
		lastWashNoticeKey = key;

		var lang = resolveWashNoticeLanguage();
		var partPhrases = lang === 'zh' ? {
			vagina: [
				'无论清水怎样冲刷过腿间，残留在阴道里的黏滑液体就是冲不掉，依旧温热地留在体内。',
				'你一遍遍清洗自己，可那股顽固的液体仍藏在阴道深处，水流根本触及不到。',
				'水流洗净了皮肤，可阴道里那种温热而充盈的异物感依旧挥之不去——不管怎么做都冲不出来。'
			],
			anus: [
				'你仔细擦洗、反复冲淋，但深藏在后穴里的黏稠液体怎么也洗不掉。',
				'温水冲刷过身体，可肛门深处仍留着无法触及的东西，水流根本带不走它。',
				'无论洗得多仔细，残留在后穴里的滑腻感都没有消失，让你觉得自己依旧不干净。'
			],
			mouth: [
				'你反复漱口、吐水，可喉咙深处那股滑腻的味道怎么都散不去。',
				'即使漱过口，你仍能感觉到口腔里黏糊糊的残留，怎么也冲不掉。',
				'你试着把那股味道洗掉，但嘴里的浓稠残留依旧顽固地留着。'
			],
			fallback: ['尽管已经清洗过，残留在体内的液体还是冲不掉。']
		} : {
			vagina: [
				'No matter how much water you let run between your legs, the slick fluid left inside your vagina refuses to wash away.',
				'You rinse yourself again and again, but a stubborn fluid stays tucked deep in your pussy, beyond the reach of the water.',
				'The water washes your skin clean, yet the warm fullness inside your vagina lingers—nothing you do can rinse it out.'
			],
			anus: [
				'You scrub and rinse thoroughly, but the thick fluid lodged deep in your rear refuses to wash away.',
				'Warm water runs over you, yet something stays buried inside your anus, too deep for the shower to reach.',
				'No matter how carefully you wash, the slick fullness left in your backside remains, making you feel unclean.'
			],
			mouth: [
				'You rinse your mouth and spit more than once, but the lingering slick taste at the back of your throat refuses to go away.',
				'Even after rinsing, you can still feel the sticky residue inside your mouth, impossible to wash out.',
				'You try to wash the taste away, but the thick remnants in your mouth linger stubbornly.'
			],
			fallback: ['Despite washing, the fluid left inside you refuses to wash away.']
		};
		var closings = lang === 'zh' ? [
			'皮肤干净了，身体深处却仍让你觉得自己很脏。',
			'羞耻与烦躁涌上脸颊——无论怎么洗，都洗不干净。',
			'你更用力地搓洗，却毫无用处；里面的东西根本洗不掉。'
		] : [
			'Your skin is clean, but you still feel dirty inside.',
			'Frustration and shame heat your cheeks—no amount of washing will make you feel clean.',
			'You scrub harder, but it makes no difference; you cannot wash away what is inside.'
		];

		var sentences = [];
		for (var i = 0; i < residue.parts.length; i++) {
			var p = residue.parts[i];
			var options = partPhrases[p.part] || partPhrases.fallback;
			sentences.push(pickRandom(options));
		}
		sentences.push(pickRandom(closings));

		var cfg = window.BodyLiquidPersistenceConfig || {};
		var base = clampNumber(Number(cfg.washNoticeBaseStress) || 12, 1, 100);
		var max = clampNumber(Number(cfg.washNoticeMaxStress) || Math.max(30, base), base, 100);
		var stress = Math.round(clampNumber(base + Math.floor(residue.totalMl / 20), base, max));

		return {
			text: sentences.join(lang === 'zh' ? '' : ' '),
			stress: stress,
			totalMl: residue.totalMl,
			parts: residue.parts,
			language: lang
		};
	}

	function getStatsHtml() {
		var stats = getStats();
		if (!stats) {
			return '<div class="small-description">暂无存档液体数据。</div>';
		}
		var info = getPartInfo();
		var rows = [];
		for (var i = 0; i < info.parts.length; i++) {
			var part = info.parts[i];
			var current = stats.currentMlByPart[part] || 0;
			var received = stats.receivedMlByPart[part] || 0;
			if (current < 0.05 && received < 0.05) continue;
			var name = PART_NAMES_ZH[part] || part;
			var isInternal = info.inner.indexOf(part) >= 0;
			rows.push(
				'<tr>' +
				'<td style="text-align:left;padding:2px 4px;">' + name + (isInternal ? '（体内）' : '') + '</td>' +
				'<td style="text-align:right;padding:2px 4px;">' + formatMl(current) + '</td>' +
				'<td style="text-align:right;padding:2px 4px;">' + formatMl(received) + '</td>' +
				'</tr>'
			);
		}
		if (!rows.length) {
			rows.push('<tr><td colspan="3" style="text-align:center;opacity:0.7;">暂无液体记录</td></tr>');
		}
		var mults = stats.decayPointMultipliers || {};
		var multSummary = ['5', '4', '3', '2', '1'].map(function (s) {
			var v = Number(mults[s]);
			if (!Number.isFinite(v)) v = 1;
			return s + ':' + (Math.round(v * 100) / 100);
		}).join(' / ');
		return [
			'<div class="small-description" style="margin-top:4px;">',
			'体内当前存量：' + formatMl(stats.currentInternalMl) + ' mL · 体内累计接收：' + formatMl(stats.internalReceivedMl) + ' mL',
			'<br>体外当前存量：' + formatMl(stats.currentExternalMl) + ' mL · 体外累计接收：' + formatMl(stats.externalReceivedMl) + ' mL',
			'<br>累计衰减：' + formatMl(stats.totalDecayedMl) + ' mL · 累计接收总计：' + formatMl(stats.totalReceivedMl) + ' mL · 基础衰减速度：' + formatMl(stats.decayMlPerHour) + ' mL/小时',
			'<br>阶段衰减倍率（点数 5→1）：' + multSummary,
			'<br>注入量：种族/体型差异化 ' + (getContextInjectionEnabled() ? '开' : '关') + ' · 随机浮动 ' + (getRandomInjectionEnabled() ? '开' : '关'),
			'</div>',
			'<table class="blp-stats-table" style="width:100%;border-collapse:collapse;font-size:0.9em;margin-top:4px;">',
			'<thead><tr><th style="text-align:left;padding:2px 4px;">部位</th><th style="text-align:right;padding:2px 4px;">当前 mL</th><th style="text-align:right;padding:2px 4px;">累计接收 mL</th></tr></thead>',
			'<tbody>' + rows.join('') + '</tbody>',
			'</table>'
		].join('');
	}

	function renderStats() {
		try {
			ensureState();
		} catch (e) { /* ignore */ }
		var containers = document.querySelectorAll('.blp-stats-container');
		var html = getStatsHtml();
		for (var i = 0; i < containers.length; i++) {
			containers[i].innerHTML = html;
		}
	}

	function renderSettings() {
		ensureOptions();
		var inputs = document.querySelectorAll('[data-blp-key]');
		for (var i = 0; i < inputs.length; i++) {
			var el = inputs[i];
			var key = el.getAttribute('data-blp-key');
			if (!key) continue;
			if (key === 'decay') {
				el.value = getDecayMlPerHour();
			} else if (key.indexOf('decay-mult-') === 0) {
				el.value = getDecayPointMultiplier(key.slice('decay-mult-'.length));
			} else if (key.indexOf('capacity-') === 0) {
				el.value = getConfiguredCapacityValue(key.slice('capacity-'.length));
			} else if (key === 'context-injection') {
				el.checked = getContextInjectionEnabled();
			} else if (key === 'random-injection') {
				el.checked = getRandomInjectionEnabled();
			} else if (key === 'wash-notice') {
				el.checked = getWashNoticeEnabled();
			} else if (key === 'decay-notice') {
				el.checked = getDecayNoticeEnabled();
			} else if (key === 'decay-notice-chance') {
				el.value = Math.round(getDecayNoticeChance() * 100);
			}
		}
	}

	function handleSettingChange(el) {
		if (!el) return;
		var key = el.getAttribute('data-blp-key');
		if (!key) return;
		if (key === 'decay') {
			el.value = setDecayMlPerHour(el.value);
		} else if (key.indexOf('decay-mult-') === 0) {
			el.value = setDecayPointMultiplier(key.slice('decay-mult-'.length), el.value);
		} else if (key.indexOf('capacity-') === 0) {
			var capKey = key.slice('capacity-'.length);
			el.value = setCapacityMl(capKey, el.value);
		} else if (key === 'context-injection') {
			setBooleanSetting('contextInjectionEnabled', !!el.checked);
		} else if (key === 'random-injection') {
			setBooleanSetting('randomInjectionEnabled', !!el.checked);
		} else if (key === 'wash-notice') {
			setBooleanSetting('washNoticeEnabled', !!el.checked);
		} else if (key === 'decay-notice') {
			setBooleanSetting('decayNoticeEnabled', !!el.checked);
		} else if (key === 'decay-notice-chance') {
			el.value = Math.round(setDecayNoticeChance(Number(el.value) / 100) * 100);
		}
		renderStats();
	}

	// ── Settings UI integration ────────────────────────────────

	function wrapVanillaOptionsGeneral() {
		var SC = window.SugarCube;
		if (!SC || !SC.Macro || typeof SC.Macro.get !== 'function') return false;
		var macro = SC.Macro.get('optionsgeneral');
		if (!macro || typeof macro.handler !== 'function') return false;
		if (macro.handler.__blpOptionsWrapped) return true;

		var original = macro.handler;
		var wrapped = function () {
			var result = original.apply(this, arguments);
			try {
				var frag = document.createDocumentFragment();
				if (typeof SC.Wikifier === 'function') {
					new SC.Wikifier(frag, '<<bodyLiquidPersistenceSettings>>');
				} else if (typeof window.wikifier === 'function') {
					var out = window.wikifier('bodyLiquidPersistenceSettings');
					if (out) frag.appendChild(out);
				}
				if (this.output && typeof this.output.appendChild === 'function') {
					this.output.appendChild(frag);
				}
			} catch (e) {
				if (window.console && console.warn) {
					console.warn('[BodyLiquidPersistence] failed to append settings UI:', e);
				}
			}
			return result;
		};
		wrapped.__blpOptionsWrapped = true;
		try {
			macro.handler = wrapped;
			return macro.handler === wrapped;
		} catch (e) {
			return false;
		}
	}

	function installOptionsUI() {
		if (optionsUIInstalled) return true;
		var mb = window.maplebirch;
		if (mb && mb.tool && typeof mb.tool.addTo === 'function') {
			try {
				mb.tool.addTo('Options', 'bodyLiquidPersistenceConfig');
				optionsUIInstalled = true;
				return true;
			} catch (e) {
				if (window.console && console.warn) {
					console.warn('[BodyLiquidPersistence] Maplebirch options registration failed, using fallback:', e);
				}
			}
		}
		if (wrapVanillaOptionsGeneral()) {
			optionsUIInstalled = true;
			return true;
		}
		return false;
	}

	window.BodyLiquidPersistence = {
		applyInternalLiquidDecay: applyDecayToNow,
		applyDecayToNow: applyDecayToNow,
		reconcileFromVanilla: reconcileFromVanilla,
		applyVanillaBodyLiquidChange: applyVanillaBodyLiquidChange,
		ensureOptions: ensureOptions,
		ensureState: ensureState,
		getDecayMlPerHour: getDecayMlPerHour,
		setDecayMlPerHour: setDecayMlPerHour,
		getDecayPointMultipliers: getDecayPointMultipliers,
		getDecayPointMultiplier: getDecayPointMultiplier,
		setDecayPointMultiplier: setDecayPointMultiplier,
		getDecayNoticeEnabled: getDecayNoticeEnabled,
		getDecayNoticeChance: getDecayNoticeChance,
		setDecayNoticeChance: setDecayNoticeChance,
		getDecayNoticeCooldownMinutes: getDecayNoticeCooldownMinutes,
		getDecayNoticeText: getDecayNoticeText,
		flushDecayNotices: flushDecayNotices,
		getCapacityMl: getCapacityMl,
		setCapacityMl: setCapacityMl,
		getMlPerPoint: getMlPerPoint,
		getContextInjectionEnabled: getContextInjectionEnabled,
		getRandomInjectionEnabled: getRandomInjectionEnabled,
		getWashNoticeEnabled: getWashNoticeEnabled,
		getInternalResidue: getInternalResidue,
		getWashNotice: getWashNotice,
		resolveWashNoticeLanguage: resolveWashNoticeLanguage,
		setBooleanSetting: setBooleanSetting,
		beginVanillaChangeBatch: beginVanillaChangeBatch,
		endVanillaChangeBatch: endVanillaChangeBatch,
		getDonorContext: getDonorContext,
		handleSettingChange: handleSettingChange,
		renderSettings: renderSettings,
		projectPoint: projectPoint,
		getStats: getStats,
		getStatsHtml: getStatsHtml,
		renderStats: renderStats,
		installOptionsUI: installOptionsUI
	};

	function bind() {
		var jq = window.jQuery;
		if (!jq) return false;
		ensureOptions();
		installOptionsUI();
		if (!window.__blpClickCaptureBound) {
			window.__blpClickCaptureBound = true;
			document.addEventListener('click', function () {
				if (!optionsUIInstalled) installOptionsUI();
			}, true);
			setTimeout(function () { if (!optionsUIInstalled) installOptionsUI(); }, 500);
			setTimeout(function () { if (!optionsUIInstalled) installOptionsUI(); }, 2000);
		}

		jq(document).off(':passageinit.bodyLiquidPersistence');
		jq(document).on(':passageinit.bodyLiquidPersistence', function () {
			try {
				ensureOptions();
				if (!optionsUIInstalled) installOptionsUI();
				reconcileFromVanilla();
			} catch (e) {
				if (window.console && console.warn) {
					console.warn('[BodyLiquidPersistence] passageinit handler failed:', e);
				}
			}
		});

		jq(document).off(':passagestart.bodyLiquidPersistence :passageend.bodyLiquidPersistence :passagedisplay.bodyLiquidPersistence');
		jq(document).on(':passagestart.bodyLiquidPersistence', function () {
			var name = getCurrentPassageName();
			savedInner = RESTORE_PASSAGES.indexOf(name) >= 0 ? snapshotInnerState() : null;
		});
		jq(document).on(':passagedisplay.bodyLiquidPersistence', function () {
			try {
				flushDecayNotices();
			} catch (e) { /* ignore notice flush errors */ }
		});
		jq(document).on(':passageend.bodyLiquidPersistence', function () {
			try {
				if (savedInner && RESTORE_PASSAGES.indexOf(getCurrentPassageName()) >= 0) {
					restoreInnerState(savedInner);
				}
				savedInner = null;
				reconcileFromVanilla();
			} catch (e) {
				if (window.console && console.warn) {
					console.warn('[BodyLiquidPersistence] passageend handler failed:', e);
				}
			}
		});

		// Initial sync if a game is already active.
		try {
			reconcileFromVanilla();
		} catch (e) { /* ignore */ }
		return true;
	}

	if (!bind()) {
		window.addEventListener('DOMContentLoaded', bind, { once: true });
	}
})();
