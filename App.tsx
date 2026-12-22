import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  Calendar,
  CandlestickChart,
  CreditCard,
  Home,
  MessageCircle,
  Radio,
  Target,
  User,
  X,
} from 'lucide-react';
import { ChartLockedSignal, LiveSignalCard } from './components/LiveSignalCard';
import { GoldPriceChart } from './components/GoldPriceChart';
import { AssetSearchBar } from './components/AssetSearchBar';
import {
  DEFAULT_FAST_MOMENTUM_CONFIG,
  DEFAULT_SUPERTREND_CONFIG,
  IndicatorsModal,
} from './components/IndicatorsModal';
import { SubscriptionPanel } from './components/SubscriptionModal';
import { AccountTabView } from './components/SignalsAndAccount';
import { PivotPointsTab } from './components/PivotPointsTab';
import { TabErrorBoundary } from './components/TabErrorBoundary';
import { EconomicNewsTicker } from './components/EconomicNewsTicker';
import { EconomicCalendarView } from './components/EconomicCalendarView';
import { AdminPanel } from './components/AdminPanel';
import { PWAInstallButton } from './components/PWAInstallButton';
import { OfflineIndicator } from './components/OfflineIndicator';
import { StepIndexSearchBar } from './components/StepIndexSearchBar';
import { CORE_SYMBOLS, SearchInstrument } from './utils/universalMarketCatalog';
import { StepIndexItem, isDerivSymbolCode, resolveCanonicalDerivSymbol } from './utils/derivStepIndices';
import { useDerivLiveStream } from './hooks/useDerivLiveStream';
import { PreviousDayOhlc, getUtcDayKey, writeCachedDailyOhlc } from './utils/pivotPoints';
import {
  AlertCondition,
  AlertRule,
  AppTab,
  AssetSymbol,
  CandlePoint,
  EconomicCalendarResponse,
  FastMomentumConfig,
  IsxDailyQuote,
  LiveMarketResponse,
  LiveTickMessage,
  MarketAsset,
  MarketConnectionStatus,
  MarketDataProvider,
  SignalDisplayMode,
  SuperTrendConfig,
  TimeframeId,
} from './types/market';
import {
  LiveTickSample,
  SUPPORTED_ASSETS,
  TIMEFRAMES,
  applyLivePriceTicksBatch,
  formatCountdown,
  generateAssetCandles,
  getAssetBySymbol,
  getRemainingCandleMs,
  getTimeframeDurationMs,
  isXauusdOutlier,
  rollNewCandleAtBoundary,
  sanitizeXauusdCandles,
} from './data/marketFeed';
import {
  analyzeCandles,
  computeSuperTrend,
  extractSignalHistory,
  formatPrice,
} from './utils/trendEngine';
import { computeEstimatedLiquidity } from './utils/liquidityMeter';
import { getUpcomingHighImpactWarning } from './utils/economicCalendar';
import {
  AppSettings,
  DEFAULT_APP_SETTINGS,
  buildWhatsappSupportUrl,
} from './config/appSettings';
import { getOrCreateDeviceId } from './utils/deviceId';

const RULES_KEY = 'gold_academy_alert_rules_v1';
const SELECTED_SYMBOL_KEY = 'gold_academy_selected_symbol_v1';
const SELECTED_ASSET_KEY = 'gold_academy_selected_asset_v2';
const TIMEFRAME_KEY = 'gold_academy_timeframe_v1';
const MOMENTUM_KEY = 'gold_academy_momentum_v1';
const SUPERTREND_KEY = 'gold_academy_supertrend_v1';
const SIGNAL_MODE_KEY = 'gold_academy_signal_mode_v1';
const LAST_QUOTES_KEY = 'gold_academy_last_quotes_v1';

interface SavedQuoteEntry {
  price: number;
  updatedAt: string;
}

function readSavedQuotes(): Record<string, SavedQuoteEntry> {
  try {
    const raw = localStorage.getItem(LAST_QUOTES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, SavedQuoteEntry>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function persistSavedQuote(symbol: string, price: number, updatedAt: string): void {
  try {
    if (!Number.isFinite(price) || price <= 0) return;
    const all = readSavedQuotes();
    all[symbol] = { price, updatedAt };
    localStorage.setItem(LAST_QUOTES_KEY, JSON.stringify(all));
  } catch {
    // Ignore storage issues
  }
}

function parseSavedTimeframe(): TimeframeId {
  try {
    const saved = localStorage.getItem(TIMEFRAME_KEY);
    if (TIMEFRAMES.some((t) => t.id === saved)) return saved as TimeframeId;
  } catch {
    // Ignore storage issues
  }
  return 'M15';
}

const DEFAULT_RULES: AlertRule[] = [
  {
    id: 'gold-rule-1',
    assetId: 'xauusd',
    symbol: 'XAUUSD',
    timeframe: 'M15',
    condition: 'signal_flip',
    note: 'تنبيه فوري عند تغيّر اتجاه إشارة الرادار المباشرة',
    enabled: true,
    createdAt: '2026-12-18',
  },
];

const NAV_TABS: {
  id: AppTab;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  { id: 'home', label: 'الرئيسية', icon: Home },
  { id: 'chart', label: 'الشارت', icon: CandlestickChart },
  { id: 'signals', label: 'الإشارات', icon: Radio },
  { id: 'subscription', label: 'الاشتراك', icon: CreditCard },
  { id: 'account', label: 'الحساب', icon: User },
];

export default function App() {
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const [showAdmin, setShowAdmin] = useState<boolean>(() => window.location.hash === '#admin');
  const [activeTab, setActiveTab] = useState<AppTab>('home');
  const [selectedAsset, setSelectedAsset] = useState<MarketAsset>(() => {
    try {
      const raw = localStorage.getItem(SELECTED_ASSET_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as MarketAsset;
        if (parsed && typeof parsed.symbol === 'string' && parsed.symbol.trim()) {
          const canon = resolveCanonicalDerivSymbol(parsed.symbol);
          const isDeriv = parsed.kind === 'deriv' || isDerivSymbolCode(canon);
          return {
            ...parsed,
            symbol: canon,
            kind: isDeriv ? 'deriv' : parsed.kind,
          };
        }
      }
      const saved = localStorage.getItem(SELECTED_SYMBOL_KEY);
      return getAssetBySymbol(saved);
    } catch {
      return SUPPORTED_ASSETS[0];
    }
  });
  const selectedSymbol = selectedAsset.symbol;
  const isCoreAsset = CORE_SYMBOLS.has(selectedAsset.symbol) && (!selectedAsset.kind || selectedAsset.kind === 'core');
  const isDerivAsset = selectedAsset.kind === 'deriv' || isDerivSymbolCode(selectedAsset.symbol);
  const isIsxAsset = selectedAsset.kind === 'isx';
  const [derivDailyOhlc, setDerivDailyOhlc] = useState<PreviousDayOhlc | null>(null);
  const [isxQuote, setIsxQuote] = useState<IsxDailyQuote | null>(null);
  const [isxDailyOhlc, setIsxDailyOhlc] = useState<PreviousDayOhlc | null>(null);
  const [isLoadingIsx, setIsLoadingIsx] = useState(false);
  const isxReqIdRef = useRef(0);
  const [isSymbolUnavailable, setIsSymbolUnavailable] = useState(false);
  const [derivError, setDerivError] = useState<string | null>(null);
  const [derivReconnectNonce, setDerivReconnectNonce] = useState(0);

  const [timeframe, setTimeframe] = useState<TimeframeId>(() => parseSavedTimeframe());
  const [isLive, setIsLive] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [candles, setCandles] = useState<CandlePoint[]>([]);
  const [liveSpotPrice, setLiveSpotPrice] = useState<{
    symbol: AssetSymbol;
    price: number;
    updatedAt: string;
  } | null>(null);
  const liveSpotPriceRef = useRef<{
    symbol: AssetSymbol;
    price: number;
    updatedAt: string;
  } | null>(null);
  liveSpotPriceRef.current = liveSpotPrice;
  const savedIndicatorStateRef = useRef<{ momentum: boolean; trendRadar: boolean } | null>(null);
  const [isLoadingMarket, setIsLoadingMarket] = useState(false);
  const clientMarketCacheRef = useRef>(new Map());
  const candlesSourceRef = useRef<'live' | 'demo'>('demo');
  const activeKeyRef = useRef<string>(`${selectedAsset.symbol}:${timeframe}`);
  activeKeyRef.current = `${selectedAsset.symbol}:${timeframe}`;
  const [marketMeta, setMarketMeta] = useState<{
    source: 'live' | 'demo';
    provider: MarketDataProvider | null;
    status: MarketConnectionStatus;
    statusLabel: string;
    marketOpen: boolean;
    updatedAt: string | null;
  }>(() => {
    const savedQuote = readSavedQuotes()[selectedAsset.symbol];
    return {
      source: 'demo',
      provider: null,
      status: 'reconnecting',
      statusLabel: 'إعادة اتصال',
      marketOpen: true,
      updatedAt: savedQuote?.updatedAt ?? null,
    };
  });
  const marketReqIdRef = useRef(0);
  const marketAbortRef = useRef<AbortController | null>(null);
  const marketInFlightKeyRef = useRef<string | null>(null);
  const marketLastFetchAtRef = useRef>(new Map());
  const lastLiveTickAtRef = useRef<number>(0);
  const clockOffsetMsRef = useRef<number>(0);
  const marketOpenRef = useRef<boolean>(true);
  marketOpenRef.current = marketMeta.marketOpen;
  const lastBarSlotRef = useRef<number>(
    Math.floor(Date.now() / getTimeframeDurationMs(parseSavedTimeframe()))
  );

  const [momentumConfig, setMomentumConfig] = useState<FastMomentumConfig>(() => {
    try {
      const raw = localStorage.getItem(MOMENTUM_KEY);
      if (!raw) return DEFAULT_FAST_MOMENTUM_CONFIG;
      const parsed = JSON.parse(raw) as Partial<FastMomentumConfig>;
      return {
        enabled: parsed.enabled !== false,
        period: DEFAULT_FAST_MOMENTUM_CONFIG.period,
        showSignals: parsed.showSignals !== false,
      };
    } catch {
      return DEFAULT_FAST_MOMENTUM_CONFIG;
    }
  });

  const [superTrendConfig, setSuperTrendConfig] = useState<SuperTrendConfig>(() => {
    try {
      const raw = localStorage.getItem(SUPERTREND_KEY);
      if (!raw) return DEFAULT_SUPERTREND_CONFIG;
      const parsed = JSON.parse(raw) as Partial<SuperTrendConfig>;
      return {
        enabled: Boolean(parsed.enabled),
        atrPeriod: DEFAULT_SUPERTREND_CONFIG.atrPeriod,
        multiplier: DEFAULT_SUPERTREND_CONFIG.multiplier,
        showSignals: parsed.showSignals !== false,
      };
    } catch {
      return DEFAULT_SUPERTREND_CONFIG;
    }
  });

  const [signalDisplayMode, setSignalDisplayMode] = useState<SignalDisplayMode>(() => {
    try {
      const saved = localStorage.getItem(SIGNAL_MODE_KEY);
      if (saved === 'combined' || saved === 'momentum_only' || saved === 'supertrend_only') {
        return saved;
      }
    } catch {
      // Ignore storage issues
    }
    return 'combined';
  });

  const [rules, setRules] = useState<AlertRule[]>(() => {
    try {
      const raw = localStorage.getItem(RULES_KEY);
      return raw ? (JSON.parse(raw) as AlertRule[]) : DEFAULT_RULES;
    } catch {
      return DEFAULT_RULES;
    }
  });

  const [showAlertModal, setShowAlertModal] = useState(false);
  const [showIndicatorsModal, setShowIndicatorsModal] = useState(false);
  const [signalsSubTab, setSignalsSubTab] = useState<'pivots' | 'calendar'>('pivots');
  const [economicCalendar, setEconomicCalendar] = useState<EconomicCalendarResponse | null>(null);
  const [isLoadingCalendar, setIsLoadingCalendar] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const [alertCondition, setAlertCondition] = useState<AlertCondition>('signal_flip');
  const [alertTarget, setAlertTarget] = useState(String(SUPPORTED_ASSETS[0].basePrice));
  const [alertNote, setAlertNote] = useState('');

  // Discreet triple-tap counter on the gold emblem to open Admin Panel
  const tapRef = useRef<{ count: number; timer: number | null }>({ count: 0, timer: null });

  const whatsappUrl = useMemo(
    () => buildWhatsappSupportUrl(settings.whatsappNumber),
    [settings.whatsappNumber]
  );

  const fetchSettings = useCallback(async () => {
    try {
      const res = await fetch('/api/settings');
      if (!res.ok) return;
      const data = (await res.json()) as AppSettings;
      if (data?.whatsappNumber && Array.isArray(data?.plans)) {
        setSettings(data);
      }
    } catch {
      // Keep default settings if network temporarily unavailable
    }
  }, []);

  const fetchEconomicCalendar = useCallback(async (forceRefresh = false) => {
    setIsLoadingCalendar(true);
    try {
      const res = await fetch(
        forceRefresh ? '/api/economic-calendar?refresh=1' : '/api/economic-calendar'
      );
      if (!res.ok) {
        setEconomicCalendar({
          status: 'unavailable',
          source: 'Forex Factory Live Feed',
          coverageNote: '',
          updatedAt: null,
          events: [],
          errorMessage: 'تعذر جلب البيانات الاقتصادية الحية حالياً. يرجى المحاولة لاحقاً.',
        });
        return;
      }
      const data = (await res.json()) as EconomicCalendarResponse;
      if (data && (data.status === 'live' || data.status === 'unavailable')) {
        setEconomicCalendar(data);
      }
    } catch {
      setEconomicCalendar({
        status: 'unavailable',
        source: 'Forex Factory Live Feed',
        coverageNote: '',
        updatedAt: null,
        events: [],
        errorMessage: 'تعذر الاتصال بخدمة التقويم الاقتصادي المباشر.',
      });
    } finally {
      setIsLoadingCalendar(false);
    }
  }, []);

  useEffect(() => {
    document.documentElement.classList.add('dark');
    fetchSettings();
    fetchEconomicCalendar(false);
    const calTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        fetchEconomicCalendar(false);
      }
    }, 30 * 60 * 1000);
    return () => window.clearInterval(calTimer);
  }, [fetchSettings, fetchEconomicCalendar]);

  // Silent unique-device heartbeat (every 60s while app is open in foreground)
  useEffect(() => {
    const deviceId = getOrCreateDeviceId();
    let lastSentAt = 0;

    const sendHeartbeat = (isInitial = false) => {
      if (!isInitial && document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (!isInitial && now - lastSentAt < 45_000) return;
      lastSentAt = now;
      fetch('/api/device/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId, isInitial }),
      }).catch(() => {
        // Ignore transient offline errors silently
      });
    };

    sendHeartbeat(true);

    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        sendHeartbeat(false);
      }
    }, 60_000);

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        sendHeartbeat(false);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  // Listen for #admin hash navigation
  useEffect(() => {
    const onHashChange = () => {
      setShowAdmin(window.location.hash === '#admin');
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(RULES_KEY, JSON.stringify(rules));
    } catch {
      // Ignore storage quota issues
    }
  }, [rules]);

  useEffect(() => {
    try {
      localStorage.setItem(SELECTED_SYMBOL_KEY, selectedSymbol);
      localStorage.setItem(SELECTED_ASSET_KEY, JSON.stringify(selectedAsset));
    } catch {
      // Ignore storage quota issues
    }
  }, [selectedSymbol, selectedAsset]);

  useEffect(() => {
    try {
      localStorage.setItem(TIMEFRAME_KEY, timeframe);
    } catch {
      // Ignore storage quota issues
    }
  }, [timeframe]);

  useEffect(() => {
    try {
      localStorage.setItem(MOMENTUM_KEY, JSON.stringify(momentumConfig));
    } catch {
      // Ignore storage quota issues
    }
  }, [momentumConfig]);

  useEffect(() => {
    try {
      localStorage.setItem(SUPERTREND_KEY, JSON.stringify(superTrendConfig));
    } catch {
      // Ignore storage quota issues
    }
  }, [superTrendConfig]);

  useEffect(() => {
    try {
      localStorage.setItem(SIGNAL_MODE_KEY, signalDisplayMode);
    } catch {
      // Ignore storage quota issues
    }
  }, [signalDisplayMode]);

  // Clean up deprecated storage key from removed feature
  useEffect(() => {
    try {
      localStorage.removeItem('gold_academy_liquidity_v1');
    } catch {
      // Ignore storage issues
    }
  }, []);

  const fetchLiveMarket = useCallback(
    async (symbol: AssetSymbol, tf: TimeframeId, showSpinner = false, force = false) => {
      const cacheKey = `${symbol}:${tf}`;
      if (!force && typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        return;
      }

      const now = Date.now();
      const lastFetched = marketLastFetchAtRef.current.get(cacheKey) ?? 0;
      if (!force) {
        if (marketInFlightKeyRef.current === cacheKey) return;
        if (now - lastFetched < 2_000) return;
      }

      // Cancel any superseded request so slow mobile connections never pile up
      if (marketAbortRef.current && marketInFlightKeyRef.current !== cacheKey) {
        marketAbortRef.current.abort();
      }
      const controller = new AbortController();
      marketAbortRef.current = controller;
      marketInFlightKeyRef.current = cacheKey;
      marketLastFetchAtRef.current.set(cacheKey, now);

      const reqId = ++marketReqIdRef.current;
      if (showSpinner) setIsLoadingMarket(true);
      try {
        const res = await fetch(
          `/api/market/candles?symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(tf)}`,
          { signal: controller.signal }
        );
        if (!res.ok) return;
        const data = (await res.json()) as LiveMarketResponse;
        if (reqId !== marketReqIdRef.current) return;

        const hasFreshWsTick = Date.now() - lastLiveTickAtRef.current < 15000;
        const resolvedStatus: MarketConnectionStatus =
          hasFreshWsTick && data.marketOpen
            ? 'live'
            : data.status === 'error'
            ? data.marketOpen
              ? 'delayed'
              : 'closed'
            : data.status;
        const resolvedLabel =
          hasFreshWsTick && data.marketOpen
            ? 'مباشر'
            : resolvedStatus === 'live'
            ? 'مباشر'
            : resolvedStatus === 'reconnecting'
            ? 'إعادة اتصال'
            : resolvedStatus === 'closed'
            ? 'السوق مغلق'
            : resolvedStatus === 'delayed'
            ? 'متأخر/محفوظ'
            : data.statusLabel;

        setMarketMeta({
          source: data.source,
          provider: data.provider,
          status: resolvedStatus,
          statusLabel: resolvedLabel,
          marketOpen: data.marketOpen,
          updatedAt: data.updatedAt,
        });

        if (Number.isFinite(data.price) && data.price > 0) {
          persistSavedQuote(symbol, data.price, data.updatedAt);
          if (!hasFreshWsTick) {
            setLiveSpotPrice({ symbol, price: data.price, updatedAt: data.updatedAt });
          }
        }

        if (data.source === 'live' && Array.isArray(data.candles) && data.candles.length >= 2) {
          const sanitizedIncoming =
            symbol === 'XAUUSD' ? sanitizeXauusdCandles(data.candles, tf) : data.candles;
          if (sanitizedIncoming.length >= 2) {
            const cleanData: LiveMarketResponse =
              symbol === 'XAUUSD' ? { ...data, candles: sanitizedIncoming } : data;
            clientMarketCacheRef.current.set(cacheKey, cleanData);
            setCandles((prev) => {
              const incoming = sanitizedIncoming;
              if (activeKeyRef.current !== cacheKey) return prev;

              const prevWasLive = candlesSourceRef.current === 'live';
              const prevLast = prev[prev.length - 1];
              const incLast = incoming[incoming.length - 1];
              const sameRegime =
                symbol !== 'XAUUSD' ||
                !prevLast ||
                !incLast ||
                !isXauusdOutlier(prevLast.close, incLast.close, tf);

              // Never merge demo/fallback or different-regime cached candles into live XAUUSD bars
              if (!prevWasLive || !sameRegime) {
                candlesSourceRef.current = 'live';
                return incoming;
              }

              // Preserve rolled-over active candle if it is strictly newer than API's latest closed candle
              if (
                prev.length >= 10 &&
                prevLast &&
                incLast &&
                prev[0]?.timestamp === incoming[0]?.timestamp &&
                prevLast.timestamp > incLast.timestamp
              ) {
                candlesSourceRef.current = 'live';
                return [...incoming, prevLast].slice(-300);
              }

              // If we already have a fresher WebSocket tick on the active candle, preserve its close/high/low
              if (
                hasFreshWsTick &&
                prev.length >= 10 &&
                prevLast &&
                incLast &&
                prevLast.timestamp === incLast.timestamp
              ) {
                const mergedLast: CandlePoint = {
                  ...incLast,
                  close: prevLast.close,
                  high: Math.max(incLast.high, prevLast.high),
                  low: Math.min(incLast.low, prevLast.low),
                  volume: Math.max(incLast.volume, prevLast.volume),
                };
                candlesSourceRef.current = 'live';
                return [...incoming.slice(0, -1), mergedLast];
              }

              if (
                prev.length === incoming.length &&
                prevLast &&
                incLast &&
                prev[0]?.timestamp === incoming[0]?.timestamp &&
                prevLast.timestamp === incLast.timestamp &&
                prevLast.close === incLast.close &&
                prevLast.high === incLast.high &&
                prevLast.low === incLast.low &&
                prevLast.open === incLast.open
              ) {
                candlesSourceRef.current = 'live';
                return prev;
              }

              if (
                prev.length === incoming.length &&
                prev.length >= 2 &&
                prev[0]?.timestamp === incoming[0]?.timestamp &&
                prevLast.timestamp === incLast.timestamp &&
                prev[prev.length - 2].close === incoming[incoming.length - 2].close
              ) {
                candlesSourceRef.current = 'live';
                return [...prev.slice(0, -1), incLast];
              }

              candlesSourceRef.current = 'live';
              return incoming;
            });
          }
        } else if (data.source === 'demo') {
          if (CORE_SYMBOLS.has(symbol)) {
            setIsSymbolUnavailable(false);
            const coreAsset = getAssetBySymbol(symbol);
            const liveAnchorPrice =
              Number.isFinite(data.price) && data.price > 0 ? data.price : coreAsset.basePrice;
            // Only keep previous candles if they are genuine cached live history for the same price regime
            setCandles((prev) => {
              const hasCachedLive =
                clientMarketCacheRef.current.has(cacheKey) &&
                candlesSourceRef.current === 'live' &&
                prev.length >= 10;
              if (hasCachedLive) {
                return prev;
              }
              const seededAsset: MarketAsset =
                symbol === 'XAUUSD' && liveAnchorPrice > 0
                  ? { ...coreAsset, basePrice: liveAnchorPrice }
                  : coreAsset;
              // Re-seed if empty, switching from live->demo, or if existing demo seed is far from live price
              const prevClose = prev[prev.length - 1]?.close ?? 0;
              const needReseed =
                prev.length < 10 ||
                (symbol === 'XAUUSD' &&
                  liveAnchorPrice > 0 &&
                  (prevClose <= 0 || Math.abs(prevClose - liveAnchorPrice) / liveAnchorPrice > 0.02));
              if (!needReseed) {
                return prev;
              }
              candlesSourceRef.current = 'demo';
              return generateAssetCandles(seededAsset, tf, 200);
            });
          } else if (data.status === 'error') {
            setIsSymbolUnavailable(true);
            candlesSourceRef.current = 'demo';
            setCandles([]);
            setMarketMeta({
              source: 'demo',
              provider: null,
              status: 'error',
              statusLabel: 'الرمز غير متوفر حالياً',
              marketOpen: false,
              updatedAt: data.updatedAt,
            });
          }
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (reqId !== marketReqIdRef.current) return;
        const hasFreshWsTick = Date.now() - lastLiveTickAtRef.current < 15000;
        if (hasFreshWsTick) return;
        setMarketMeta((prev) => ({
          ...prev,
          status: prev.marketOpen ? 'delayed' : 'closed',
          statusLabel: prev.marketOpen ? 'متأخر/محفوظ' : 'السوق مغلق',
        }));
      } finally {
        if (marketInFlightKeyRef.current === cacheKey && marketAbortRef.current === controller) {
          marketInFlightKeyRef.current = null;
          marketAbortRef.current = null;
        }
        if (reqId === marketReqIdRef.current) {
          setIsLoadingMarket(false);
        }
      }
    },
    []
  );

  // On symbol/timeframe switch: show cached live history immediately if available; otherwise keep current candles until data arrives
  useEffect(() => {
    setAlertTarget(String(selectedAsset.basePrice > 0 ? selectedAsset.basePrice : ''));
    lastLiveTickAtRef.current = 0;
    setLiveSpotPrice((prev) => (prev && prev.symbol === selectedAsset.symbol ? prev : null));
    lastBarSlotRef.current = Math.floor(
      (Date.now() + clockOffsetMsRef.current) / getTimeframeDurationMs(timeframe)
    );

    const cacheKey = `${selectedAsset.symbol}:${timeframe}`;
    const cached = clientMarketCacheRef.current.get(cacheKey);
    if (cached && cached.candles.length >= 2) {
      const cleanCached =
        selectedAsset.symbol === 'XAUUSD'
          ? sanitizeXauusdCandles(cached.candles, timeframe)
          : cached.candles;
      candlesSourceRef.current = cached.source;
      setCandles(cleanCached.length >= 2 ? cleanCached : cached.candles);
      setMarketMeta({
        source: cached.source,
        provider: cached.provider,
        status: cached.status,
        statusLabel: cached.statusLabel,
        marketOpen: cached.marketOpen,
        updatedAt: cached.updatedAt,
      });
    } else {
      candlesSourceRef.current = 'demo';
      const savedQuote = readSavedQuotes()[selectedAsset.symbol];
      if (savedQuote) {
        setMarketMeta((prev) => ({
          ...prev,
          status: prev.marketOpen ? 'reconnecting' : 'closed',
          statusLabel: prev.marketOpen ? 'إعادة اتصال' : 'السوق مغلق',
          updatedAt: savedQuote.updatedAt,
        }));
      }
    }
  }, [selectedAsset, timeframe]);

  // Clear stale Deriv OHLC / unavailable status whenever asset or timeframe changes
  useEffect(() => {
    setIsSymbolUnavailable(false);
    if (!isDerivAsset) {
      setDerivDailyOhlc(null);
    }
  }, [selectedAsset.symbol, timeframe, isDerivAsset]);

  // Direct Deriv WebSocket live stream (candles + ticks + D1 OHLC) for synthetic indices
  const handleDerivMeta = useCallback(
    (meta: {
      source: 'live' | 'demo';
      status: MarketConnectionStatus;
      statusLabel: string;
      marketOpen: boolean;
      updatedAt: string;
    }) => {
      setMarketMeta((prev) => ({ ...prev, ...meta, provider: null }));
    },
    []
  );
  const handleDerivDecimals = useCallback((nextDecimals: number) => {
    setSelectedAsset((prev) =>
      prev.decimals === nextDecimals ? prev : { ...prev, decimals: nextDecimals }
    );
  }, []);

  const handleDerivLivePrice = useCallback(
    (price: number, timestampMs: number) => {
      if (!Number.isFinite(price) || price <= 0) return;
      lastLiveTickAtRef.current = Date.now();
      setLiveSpotPrice({
        symbol: selectedAsset.symbol,
        price,
        updatedAt: new Date(timestampMs).toISOString(),
      });
    },
    [selectedAsset.symbol]
  );

  useDerivLiveStream({
    asset: selectedAsset,
    timeframe,
    enabled: !showAdmin && isLive && isDerivAsset,
    reconnectNonce: derivReconnectNonce,
    onCandles: setCandles,
    onMeta: handleDerivMeta,
    onDailyOhlc: setDerivDailyOhlc,
    onLivePrice: handleDerivLivePrice,
    onDecimals: handleDerivDecimals,
    onUnavailable: setIsSymbolUnavailable,
    onError: setDerivError,
  });

  // Real-time WebSocket stream (for core 7 symbols) with auto-reconnect & frame-coalesced candle updates
  const wsSymbolRef = useRef<AssetSymbol>(selectedAsset.symbol);
  wsSymbolRef.current = selectedAsset.symbol;
  const wsTimeframeRef = useRef<TimeframeId>(timeframe);
  wsTimeframeRef.current = timeframe;
  const wsDecimalsRef = useRef<number>(selectedAsset.decimals);
  wsDecimalsRef.current = selectedAsset.decimals;

  useEffect(() => {
    if (showAdmin || !isLive || !isCoreAsset) return;

    let cancelled = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let staleTimer: number | null = null;
    let throttleTimer: number | null = null;
    let rafId: number | null = null;
    let backoffMs = 1000;
    const THROTTLE_MS = 0;
    let pendingKey = activeKeyRef.current;
    let pendingTicks: LiveTickSample[] = [];
    let latestTickMeta: {
      symbol: AssetSymbol;
      price: number;
      status: MarketConnectionStatus;
      statusLabel: string;
      marketOpen: boolean;
      provider: MarketDataProvider | null;
      updatedAt: string;
    } | null = null;

    const flushPendingTicks = () => {
      rafId = null;
      if (cancelled || !pendingTicks.length || !latestTickMeta) {
        pendingTicks = [];
        latestTickMeta = null;
        return;
      }

      const currentKey = activeKeyRef.current;
      if (pendingKey !== currentKey || latestTickMeta.symbol !== wsSymbolRef.current) {
        pendingTicks = [];
        latestTickMeta = null;
        pendingKey = currentKey;
        return;
      }

      const batch = pendingTicks;
      const meta = latestTickMeta;
      pendingTicks = [];
      latestTickMeta = null;

      const tf = wsTimeframeRef.current;
      const decimals = wsDecimalsRef.current;
      const activeSym = wsSymbolRef.current;
      setCandles((prev) => {
        if (activeSym === 'XAUUSD' && candlesSourceRef.current !== 'live') {
          const prevClose = prev[prev.length - 1]?.close ?? 0;
          // Never merge a live XAUUSD tick onto mismatched demo/fallback candles (prevents 2781->3670 spike)
          if (
            meta.price > 0 &&
            (prev.length < 2 || prevClose <= 0 || isXauusdOutlier(meta.price, prevClose, tf))
          ) {
            const freshSeed = generateAssetCandles(
              { ...getAssetBySymbol('XAUUSD'), basePrice: meta.price },
              tf,
              200
            );
            return applyLivePriceTicksBatch(freshSeed, tf, batch, decimals, activeSym);
          }
        }
        return applyLivePriceTicksBatch(prev, tf, batch, decimals, activeSym);
      });
      setMarketMeta((prev) => ({
        source: candlesSourceRef.current === 'live' ? 'live' : prev.source,
        provider: meta.provider ?? prev.provider,
        status: meta.status,
        statusLabel: meta.statusLabel,
        marketOpen: meta.marketOpen,
        updatedAt: meta.updatedAt,
      }));
      const lastSampleTs = batch[batch.length - 1]?.timestamp;
      if (typeof lastSampleTs === 'number' && Math.abs(lastSampleTs - Date.now()) < 30000) {
        const nowSynced = Date.now() + clockOffsetMsRef.current;
        setNowMs((prev) =>
          Math.floor(prev / 1000) === Math.floor(nowSynced / 1000) ? prev : nowSynced
        );
      }
      setLiveSpotPrice({
        symbol: meta.symbol,
        price: meta.price,
        updatedAt: meta.updatedAt,
      });
      persistSavedQuote(meta.symbol, meta.price, meta.updatedAt);
    };

    const scheduleFlush = () => {
      if (throttleTimer !== null || rafId !== null) return;
      if (THROTTLE_MS <= 0) {
        rafId = window.requestAnimationFrame(flushPendingTicks);
        return;
      }
      throttleTimer = window.setTimeout(() => {
        throttleTimer = null;
        if (cancelled) return;
        rafId = window.requestAnimationFrame(flushPendingTicks);
      }, THROTTLE_MS);
    };

    const scheduleReconnect = () => {
      if (cancelled || reconnectTimer !== null) return;
      const delay = backoffMs;
      backoffMs = Math.min(15000, Math.round(backoffMs * 1.6));
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    };

    const connect = () => {
      if (cancelled) return;
      try {
        const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        socket = new WebSocket(`${wsProto}//${window.location.host}/ws/market`);
      } catch {
        setMarketMeta((prev) => ({
          ...prev,
          status: prev.marketOpen ? 'delayed' : 'closed',
          statusLabel: prev.marketOpen ? 'متأخر/محفوظ' : 'السوق مغلق',
        }));
        scheduleReconnect();
        return;
      }

      socket.onopen = () => {
        if (cancelled || !socket) return;
        backoffMs = 1000;
        try {
          socket.send(
            JSON.stringify({ type: 'subscribe', symbol: wsSymbolRef.current })
          );
        } catch {
          // Ignore send failure
        }
        pingTimer = window.setInterval(() => {
          if (socket && socket.readyState === WebSocket.OPEN) {
            try {
              socket.send(JSON.stringify({ type: 'ping' }));
            } catch {
              // Ignore
            }
          }
        }, 25000);
      };

      socket.onmessage = (event) => {
        if (cancelled) return;
        try {
          const msg = JSON.parse(String(event.data)) as LiveTickMessage;
          if (typeof msg.serverTime === 'number' && Number.isFinite(msg.serverTime)) {
            const drift = msg.serverTime - Date.now();
            if (Math.abs(drift) < 120000) {
              clockOffsetMsRef.current = drift;
            }
          }
          if (msg.type === 'pong') return;
          if (msg.symbol && msg.symbol !== wsSymbolRef.current) return;

          if (msg.type === 'status' && msg.status) {
            setMarketMeta((prev) => ({
              ...prev,
              status: msg.status as MarketConnectionStatus,
              statusLabel: msg.statusLabel || prev.statusLabel,
              marketOpen: msg.marketOpen ?? prev.marketOpen,
            }));
            return;
          }

          if (msg.type === 'tick' && typeof msg.price === 'number' && Number.isFinite(msg.price)) {
            const tickTs =
              typeof msg.timestamp === 'number' && msg.timestamp > 0
                ? msg.timestamp
                : Date.now() + clockOffsetMsRef.current;
            lastLiveTickAtRef.current = Date.now();

            const currentKey = activeKeyRef.current;
            if (pendingKey !== currentKey) {
              pendingKey = currentKey;
              pendingTicks = [];
              latestTickMeta = null;
            }
            pendingTicks.push({ price: msg.price, timestamp: tickTs });
            if (pendingTicks.length > 80) {
              pendingTicks = pendingTicks.slice(-80);
            }
            latestTickMeta = {
              symbol: (msg.symbol || wsSymbolRef.current) as AssetSymbol,
              price: msg.price,
              status: msg.marketOpen === false ? 'closed' : msg.status || 'live',
              statusLabel:
                msg.marketOpen === false
                  ? 'السوق مغلق'
                  : msg.status === 'delayed'
                  ? 'متأخر/محفوظ'
                  : 'مباشر',
              marketOpen: msg.marketOpen ?? true,
              provider: msg.provider ?? null,
              updatedAt: new Date(tickTs).toISOString(),
            };
            scheduleFlush();
          }
        } catch {
          // Ignore malformed frame
        }
      };

      socket.onclose = () => {
        if (pingTimer !== null) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        if (cancelled) return;
        const stale = Date.now() - lastLiveTickAtRef.current > 15000;
        setMarketMeta((prev) => ({
          ...prev,
          status: !prev.marketOpen ? 'closed' : stale ? 'delayed' : 'reconnecting',
          statusLabel: !prev.marketOpen ? 'السوق مغلق' : stale ? 'متأخر/محفوظ' : 'إعادة اتصال',
        }));
        scheduleReconnect();
      };

      socket.onerror = () => {
        if (socket && socket.readyState !== WebSocket.CLOSED) {
          try {
            socket.close();
          } catch {
            // Ignore
          }
        }
      };
    };

    // Monitor stale ticks cleanly without flashing API error
    staleTimer = window.setInterval(() => {
      if (cancelled || !marketOpenRef.current) return;
      const age = Date.now() - lastLiveTickAtRef.current;
      if (lastLiveTickAtRef.current > 0 && age > 20000) {
        setMarketMeta((prev) =>
          prev.status === 'live'
            ? { ...prev, status: 'reconnecting', statusLabel: 'إعادة اتصال' }
            : age > 40000 && prev.status === 'reconnecting'
            ? { ...prev, status: 'delayed', statusLabel: 'متأخر/محفوظ' }
            : prev
        );
      }
    }, 5000);

    const onOnline = () => {
      if (cancelled) return;
      if (!socket || socket.readyState === WebSocket.CLOSED) {
        backoffMs = 1000;
        if (reconnectTimer !== null) {
          window.clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        setMarketMeta((prev) => ({
          ...prev,
          status: prev.marketOpen ? 'reconnecting' : 'closed',
          statusLabel: prev.marketOpen ? 'إعادة اتصال' : 'السوق مغلق',
        }));
        connect();
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') onOnline();
    };

    connect();
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      cancelled = true;
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibility);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (pingTimer !== null) window.clearInterval(pingTimer);
      if (staleTimer !== null) window.clearInterval(staleTimer);
      if (throttleTimer !== null) window.clearTimeout(throttleTimer);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      pendingTicks = [];
      latestTickMeta = null;
      if (socket) {
        try {
          socket.close();
        } catch {
          // Ignore
        }
      }
    };
  }, [showAdmin, isLive, isCoreAsset, selectedAsset.symbol]);

  const fetchIsxDailyQuote = useCallback(async (symbol: string, force = false) => {
    const reqId = ++isxReqIdRef.current;
    setIsLoadingIsx(true);
    try {
      const res = await fetch(
        `/api/isx/quote?symbol=${encodeURIComponent(symbol)}${force ? '&refresh=1' : ''}`
      );
      const data = (await res.json()) as IsxDailyQuote;
      if (reqId !== isxReqIdRef.current) return;

      setIsxQuote(data);
      const hasValidOhlc =
        data.available &&
        data.traded &&
        typeof data.high === 'number' &&
        typeof data.low === 'number' &&
        typeof data.close === 'number' &&
        data.high > 0 &&
        data.low > 0 &&
        data.close > 0 &&
        data.high >= data.low;

      if (hasValidOhlc && data.high !== null && data.low !== null && data.close !== null) {
        const effectivePrice =
          typeof data.lastPrice === 'number' && data.lastPrice > 0 ? data.lastPrice : data.close;
        const updatedLabel = data.sessionDate || data.updatedAt || '';
        setLiveSpotPrice({
          symbol,
          price: effectivePrice,
          updatedAt: updatedLabel,
        });
        const marketDayKey = getUtcDayKey(Date.now());
        const entry: PreviousDayOhlc = {
          symbol,
          marketDayKey,
          sessionDateKey: data.sessionDate || marketDayKey,
          high: data.high,
          low: data.low,
          close: data.close,
          source: 'isx',
          fetchedAt: Date.now(),
        };
        writeCachedDailyOhlc(entry);
        setIsxDailyOhlc(entry);
        setMarketMeta({
          source: 'demo',
          provider: null,
          status: 'closed',
          statusLabel: 'إغلاق يومي (D1)',
          marketOpen: false,
          updatedAt: updatedLabel,
        });
      } else {
        setLiveSpotPrice(null);
        setIsxDailyOhlc(null);
        setMarketMeta({
          source: 'demo',
          provider: null,
          status: 'closed',
          statusLabel: 'إغلاق يومي (D1)',
          marketOpen: false,
          updatedAt: data.sessionDate || '',
        });
      }
    } catch {
      if (reqId !== isxReqIdRef.current) return;
      setIsxQuote({
        symbol,
        nameAr: symbol,
        available: false,
        traded: false,
        lastPrice: null,
        open: null,
        high: null,
        low: null,
        close: null,
        change: null,
        changePct: null,
        volume: null,
        trades: null,
        sessionDate: null,
        updatedAt: null,
        source: 'isx-iq.net',
        sourceLabel: 'بورصة العراق الرسمية (ISX)',
        error: 'تعذر جلب بيانات الإغلاق اليومي من المصدر الخارجي حالياً',
      });
      setLiveSpotPrice(null);
      setIsxDailyOhlc(null);
    } finally {
      if (reqId === isxReqIdRef.current) {
        setIsLoadingIsx(false);
      }
    }
  }, []);

  // Fetch historical candles on load / asset / timeframe change (core: 60s reconcile; dynamic non-Deriv: 15s poll)
  useEffect(() => {
    if (showAdmin || isDerivAsset || isIsxAsset) {
      if (isIsxAsset) {
        setCandles([]);
        setLiveSpotPrice(null);
        setIsxDailyOhlc(null);
        setIsxQuote(null);
        setIsLoadingMarket(false);
        setIsSymbolUnavailable(false);
        setMarketMeta({
          source: 'demo',
          provider: null,
          status: 'closed',
          statusLabel: 'إغلاق يومي (D1)',
          marketOpen: false,
          updatedAt: '',
        });
        fetchIsxDailyQuote(selectedAsset.symbol, false);
      }
      return;
    }
    const cacheKey = `${selectedAsset.symbol}:${timeframe}`;
    const hasCached = clientMarketCacheRef.current.has(cacheKey);
    if (!hasCached && !isCoreAsset) {
      setCandles([]);
    }
    fetchLiveMarket(selectedAsset.symbol, timeframe, !hasCached, true);
    if (!isLive) return;
    const pollInterval = isCoreAsset ? 60000 : 15000;
    let resumeTimer: number | null = null;
    const pollTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        fetchLiveMarket(selectedAsset.symbol, timeframe, false);
      }
    }, pollInterval);
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') {
        if (resumeTimer !== null) {
          window.clearTimeout(resumeTimer);
          resumeTimer = null;
        }
        return;
      }
      if (resumeTimer !== null) window.clearTimeout(resumeTimer);
      resumeTimer = window.setTimeout(() => {
        resumeTimer = null;
        fetchLiveMarket(selectedAsset.symbol, timeframe, false);
      }, 250);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(pollTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      if (resumeTimer !== null) window.clearTimeout(resumeTimer);
    };
  }, [isLive, isCoreAsset, isDerivAsset, isIsxAsset, selectedAsset.symbol, timeframe, showAdmin, fetchLiveMarket, fetchIsxDailyQuote]);

  // Continuous 1-second candle countdown synced to server/tick clock: rolls candle automatically at 00:00
  useEffect(() => {
    if (showAdmin) return;
    const timer = window.setInterval(() => {
      const syncedNow = Date.now() + clockOffsetMsRef.current;
      setNowMs(syncedNow);
      const durationMs = getTimeframeDurationMs(timeframe);
      const slot = Math.floor(syncedNow / durationMs);
      if (slot !== lastBarSlotRef.current) {
        lastBarSlotRef.current = slot;
        const boundaryTs = slot * durationMs;
        const liveAnchor =
          liveSpotPriceRef.current &&
          liveSpotPriceRef.current.symbol === selectedAsset.symbol &&
          Number.isFinite(liveSpotPriceRef.current.price) &&
          liveSpotPriceRef.current.price > 0
            ? liveSpotPriceRef.current.price
            : undefined;
        setCandles((prevCandles) => {
          const validAnchor =
            selectedAsset.symbol === 'XAUUSD' &&
            liveAnchor &&
            prevCandles.length > 0 &&
            isXauusdOutlier(liveAnchor, prevCandles[prevCandles.length - 1].close, timeframe)
              ? undefined
              : liveAnchor;
          return rollNewCandleAtBoundary(prevCandles, timeframe, boundaryTs, validAnchor);
        });
        if (isLive && marketMeta.source === 'live' && document.visibilityState === 'visible') {
          fetchLiveMarket(selectedAsset.symbol, timeframe, false);
        }
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [showAdmin, timeframe, isLive, marketMeta.source, selectedAsset.symbol, fetchLiveMarket]);

  const countdownText = useMemo(
    () => formatCountdown(getRemainingCandleMs(timeframe, nowMs)),
    [timeframe, nowMs]
  );

  const lastUpdatedLabel = useMemo(
    () =>
      marketMeta.updatedAt
        ? new Date(marketMeta.updatedAt).toLocaleTimeString('en-GB', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          })
        : undefined,
    [marketMeta.updatedAt]
  );

  const cleanCandles = useMemo(() => {
    const base = selectedSymbol === 'XAUUSD' ? sanitizeXauusdCandles(candles, timeframe) : candles;
    if (
      base.length === 0 ||
      isIsxAsset ||
      !liveSpotPrice ||
      liveSpotPrice.symbol !== selectedSymbol ||
      !Number.isFinite(liveSpotPrice.price) ||
      liveSpotPrice.price <= 0
    ) {
      return base;
    }
    const last = base[base.length - 1];
    const spot = liveSpotPrice.price;
    if (selectedSymbol === 'XAUUSD' && isXauusdOutlier(spot, last.close, timeframe)) {
      return base;
    }
    if (spot === last.close && spot <= last.high && spot >= last.low) {
      return base;
    }
    const updatedLast: CandlePoint = {
      ...last,
      close: spot,
      high: spot > last.high ? spot : last.high,
      low: spot < last.low ? spot : last.low,
    };
    const next = base.slice();
    next[next.length - 1] = updatedLast;
    return next;
  }, [selectedSymbol, candles, timeframe, isIsxAsset, liveSpotPrice]);

  const enrichedCandles = useMemo(
    () => analyzeCandles(cleanCandles, DEFAULT_FAST_MOMENTUM_CONFIG.period),
    [cleanCandles]
  );
  // Single source of truth: chart indicator series computed once from cleanCandles
  const chartSignalSeries = useMemo(
    () =>
      computeSuperTrend(
        cleanCandles,
        DEFAULT_SUPERTREND_CONFIG.atrPeriod,
        DEFAULT_SUPERTREND_CONFIG.multiplier
      ),
    [cleanCandles]
  );
  const superTrendSeries = superTrendConfig.enabled ? chartSignalSeries : [];
  const signals = useMemo(
    () => extractSignalHistory(enrichedCandles, selectedAsset, timeframe),
    [enrichedCandles, selectedAsset, timeframe]
  );
  const highImpactWarning = useMemo(
    () =>
      economicCalendar?.status === 'live'
        ? getUpcomingHighImpactWarning(economicCalendar.events, nowMs)
        : null,
    [economicCalendar, nowMs]
  );
  const latestCandle = enrichedCandles[enrichedCandles.length - 1];
  const currentPrice =
    liveSpotPrice &&
    liveSpotPrice.symbol === selectedAsset.symbol &&
    Number.isFinite(liveSpotPrice.price) &&
    liveSpotPrice.price > 0
      ? liveSpotPrice.price
      : latestCandle && Number.isFinite(latestCandle.close) && latestCandle.close > 0
      ? latestCandle.close
      : 0;
  const hasCurrentPrice = currentPrice > 0;

  // Locate the most recent actual BUY/SELL signal drawn on the chart indicator
  const latestChartSignal = useMemo<ChartLockedSignal | null>(() => {
    if (cleanCandles.length < 12 || chartSignalSeries.length !== cleanCandles.length) {
      return null;
    }
    const d = selectedAsset.decimals;
    const minStep = Math.pow(10, -Math.max(d, 0));

    for (let i = chartSignalSeries.length - 1; i >= 0; i--) {
      const pt = chartSignalSeries[i];
      const candle = cleanCandles[i];
      if (!pt || (pt.signal !== 'buy' && pt.signal !== 'sell')) continue;
      if (pt.value === null || !Number.isFinite(pt.value) || pt.value <= 0) continue;
      if (!candle || !Number.isFinite(candle.close) || candle.close <= 0) continue;

      const action = pt.signal;
      const entry = Number(candle.close.toFixed(d));
      const sl = Number(pt.value.toFixed(d));
      const rawRisk = action === 'buy' ? entry - sl : sl - entry;
      const risk = rawRisk > 0 ? rawRisk : Math.max(Math.abs(entry - sl), minStep);
      const tp1 = Number(
        Math.max(minStep, action === 'buy' ? entry + risk * 0.5 : entry - risk * 0.5).toFixed(d)
      );
      const tp2 = Number(
        Math.max(minStep, action === 'buy' ? entry + risk * 1.0 : entry - risk * 1.0).toFixed(d)
      );

      return {
        action,
        entry,
        sl,
        tp1,
        tp2,
        candleLabel: candle.label,
        candleTime: candle.timestamp,
      };
    }

    return null;
  }, [chartSignalSeries, cleanCandles, selectedAsset.decimals]);

  const [lockedChartSignals, setLockedChartSignals] = useState<
    Record<string, ChartLockedSignal>
  >({});
  const chartSignalKey = `${selectedAsset.symbol}:${timeframe}`;

  // Freeze Entry, SL, and TP strictly until an opposite signal fires on the chart
  useEffect(() => {
    if (isLoadingMarket && candles.length < 5) return;
    if (!latestChartSignal) return;

    setLockedChartSignals((prev) => {
      const existing = prev[chartSignalKey];
      if (existing && existing.action === latestChartSignal.action) {
        return prev;
      }
      return {
        ...prev,
        [chartSignalKey]: latestChartSignal,
      };
    });
  }, [candles.length, chartSignalKey, isLoadingMarket, latestChartSignal]);

  const activeChartSignal: ChartLockedSignal | null =
    isLoadingMarket && candles.length < 5
      ? null
      : lockedChartSignals[chartSignalKey] ?? latestChartSignal ?? null;

  // Unified signal state & SL strictly mirroring the frozen chart signal
  const activeSignalInfo = useMemo<{
    state: 'buy' | 'sell' | 'wait';
    stopLoss: number | null;
    waitReason?: string;
  }>(() => {
    if (isLoadingMarket && candles.length < 5) {
      return {
        state: 'wait',
        stopLoss: null,
        waitReason: `جاري مزامنة الشمعة النشطة لفريم ${timeframe}...`,
      };
    }

    if (activeChartSignal) {
      return {
        state: activeChartSignal.action,
        stopLoss: activeChartSignal.sl,
      };
    }

    return {
      state: 'wait',
      stopLoss: null,
      waitReason: `بانتظار صدور إشارة جديدة على مؤشر الشارت لفريم ${timeframe}.`,
    };
  }, [activeChartSignal, candles.length, isLoadingMarket, timeframe]);

  // Track recent live tick timestamps (last 60s) for estimated activity velocity
  const tickHistoryRef = useRef<{ symbol: string; times: number[] }>({
    symbol: '',
    times: [],
  });
  useEffect(() => {
    if (!liveSpotPrice || liveSpotPrice.symbol !== selectedAsset.symbol) return;
    const parsedTs = Date.parse(liveSpotPrice.updatedAt);
    const ts = Number.isFinite(parsedTs) ? parsedTs : Date.now();
    if (tickHistoryRef.current.symbol !== selectedAsset.symbol) {
      tickHistoryRef.current = { symbol: selectedAsset.symbol, times: [ts] };
      return;
    }
    const cutoff = Date.now() - 60_000;
    const nextTimes = tickHistoryRef.current.times.filter((t) => t >= cutoff);
    if (nextTimes[nextTimes.length - 1] !== ts) {
      nextTimes.push(ts);
    }
    tickHistoryRef.current.times = nextTimes;
  }, [liveSpotPrice, selectedAsset.symbol]);

  const estimatedLiquidity = useMemo(() => {
    const isSameSymbol = tickHistoryRef.current.symbol === selectedAsset.symbol;
    const cutoff = nowMs - 60_000;
    const recentTicks = isSameSymbol
      ? tickHistoryRef.current.times.filter((t) => t >= cutoff)
      : [];
    const lastTickTs = recentTicks.length > 0 ? recentTicks[recentTicks.length - 1] : null;
    const lastTickAgeMs = lastTickTs !== null ? Math.max(0, nowMs - lastTickTs) : null;

    return computeEstimatedLiquidity({
      candles: cleanCandles,
      assetKind: selectedAsset.kind,
      isLiveFeed: marketMeta.source === 'live',
      nowMs,
      ticksLastMinute: recentTicks.length,
      lastTickAgeMs,
    });
  }, [cleanCandles, marketMeta.source, nowMs, selectedAsset.kind, selectedAsset.symbol]);

  const handleToggleAllIndicators = useCallback(() => {
    const anyOn = momentumConfig.enabled || superTrendConfig.enabled;
    if (anyOn) {
      savedIndicatorStateRef.current = {
        momentum: momentumConfig.enabled,
        trendRadar: superTrendConfig.enabled,
      };
      setMomentumConfig((prev) => ({ ...prev, enabled: false }));
      setSuperTrendConfig((prev) => ({ ...prev, enabled: false }));
    } else {
      const restore = savedIndicatorStateRef.current;
      if (restore && (restore.momentum || restore.trendRadar)) {
        setMomentumConfig((prev) => ({ ...prev, enabled: restore.momentum }));
        setSuperTrendConfig((prev) => ({ ...prev, enabled: restore.trendRadar }));
      } else {
        setMomentumConfig((prev) => ({ ...prev, enabled: true }));
      }
    }
  }, [momentumConfig.enabled, superTrendConfig.enabled]);

  const showToast = (message: string) => {
    setToastMsg(message);
    window.setTimeout(() => setToastMsg(null), 3200);
  };

  const openAdmin = () => {
    window.location.hash = 'admin';
    setShowAdmin(true);
  };

  const exitAdmin = () => {
    if (window.location.hash === '#admin') {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
    setShowAdmin(false);
    fetchSettings();
    fetchLiveMarket(selectedAsset.symbol, timeframe);
  };

  const handleLogoTap = () => {
    if (tapRef.current.timer) window.clearTimeout(tapRef.current.timer);
    tapRef.current.count += 1;
    if (tapRef.current.count >= 3) {
      tapRef.current.count = 0;
      openAdmin();
      return;
    }
    tapRef.current.timer = window.setTimeout(() => {
      tapRef.current.count = 0;
    }, 900);
  };

  const handleSelectSymbol = (sym: AssetSymbol) => {
    if (CORE_SYMBOLS.has(sym)) {
      setSelectedAsset(getAssetBySymbol(sym));
      return;
    }
    if (selectedAsset.symbol === sym) return;
    setSelectedAsset((prev) => ({
      ...prev,
      id: `custom:${sym}`,
      symbol: sym,
      displayName: sym,
      nameAr: sym,
      category: 'بحث مباشر',
      decimals: sym.endsWith('JPY') ? 3 : 2,
      basePrice: 0,
      volatility: 0.002,
      kind: 'forex',
    }));
  };

  const handleSelectInstrument = (instrument: SearchInstrument) => {
    if (instrument.isCore && instrument.coreSymbol) {
      setSelectedAsset(getAssetBySymbol(instrument.coreSymbol));
      return;
    }
    if (instrument.kind === 'isx') {
      setTimeframe('D1');
      setCandles([]);
      setLiveSpotPrice(null);
      setIsxQuote(null);
      setIsxDailyOhlc(null);
      setIsSymbolUnavailable(false);
    }
    setSelectedAsset({
      id: instrument.id,
      symbol: instrument.symbol,
      displayName: instrument.kind === 'deriv' ? instrument.name : instrument.symbol,
      nameAr: instrument.name,
      category: instrument.categoryAr,
      decimals: instrument.decimals,
      basePrice: 0,
      volatility: 0.002,
      is24x7: instrument.kind === 'crypto' || instrument.kind === 'deriv',
      kind: instrument.kind,
    });
  };

  const handleSelectStepIndex = (item: StepIndexItem) => {
    setSelectedAsset({
      id: `deriv:${item.symbol}`,
      symbol: item.symbol,
      displayName: item.name,
      nameAr: item.name,
      category: 'Deriv اصطناعي',
      decimals: item.defaultDecimals,
      basePrice: 0,
      volatility: 0.002,
      is24x7: true,
      kind: 'deriv',
    });
  };

  const handleSelectTimeframe = (tf: TimeframeId) => {
    setTimeframe(tf);
  };

  const handleSaveAlert = (e: React.FormEvent) => {
    e.preventDefault();
    const parsedTarget = Number(alertTarget);
    const nextRule: AlertRule = {
      id: `academy-rule-${Date.now()}`,
      assetId: selectedAsset.id,
      symbol: selectedAsset.symbol,
      timeframe,
      condition: alertCondition,
      targetPrice:
        alertCondition === 'price_target' && !Number.isNaN(parsedTarget)
          ? parsedTarget
          : undefined,
      note:
        alertNote.trim() ||
        (alertCondition === 'signal_flip'
          ? 'تنبيه عند انعكاس إشارة الرادار المباشرة'
          : alertCondition === 'price_cross_above'
          ? 'اختراق السعر أعلى خط الاتجاه الذكي'
          : alertCondition === 'price_cross_below'
          ? 'كسر السعر أسفل خط الاتجاه الذكي'
          : 'وصول السعر إلى المستوى المحدد'),
      enabled: true,
      createdAt: new Date().toISOString().slice(0, 10),
    };
    setRules((prev) => [nextRule, ...prev]);
    setShowAlertModal(false);
    setAlertNote('');
    showToast('تم إنشاء التنبيه وحفظه بنجاح.');
  };

  // Hidden Admin Panel
  if (showAdmin) {
    return (
      <AdminPanel
        settings={settings}
        onSettingsUpdated={(next) => setSettings(next)}
        onExit={exitAdmin}
      />
    );
  }

  return (
    <div className="min-h-screen bg-[#090D16] pb-24 text-slate-100">
      {/* Compact Sticky Top Header */}
      <header className="sticky top-0 z-30 border-b border-slate-800/90 bg-[#090D16]/95 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-2 px-3 sm:px-4">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={handleLogoTap}
              className="shrink-0 rounded-lg focus:outline-none"
              aria-label="الرادار الذكي للتداول"
            >
              <svg
                width="32"
                height="32"
                viewBox="0 0 36 36"
                fill="none"
                aria-hidden="true"
              >
                <rect width="36" height="36" rx="10" fill="url(#goldGrad)" />
                <path
                  d="M11 23L16 14L20 20L25 11"
                  stroke="#0B0F17"
                  strokeWidth="2.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <circle cx="25" cy="11" r="2.2" fill="#0B0F17" />
                <defs>
                  <linearGradient id="goldGrad" x1="0" y1="0" x2="36" y2="36" gradientUnits="userSpaceOnUse">
                    <stop stopColor="#FCD34D" />
                    <stop offset="0.55" stopColor="#F59E0B" />
                    <stop offset="1" stopColor="#B45309" />
                  </linearGradient>
                </defs>
              </svg>
            </button>
            <h1 className="truncate whitespace-nowrap text-xs font-bold tracking-tight text-white sm:text-base">
              الرادار الذكي للتداول - {selectedAsset.displayName || selectedAsset.symbol}
            </h1>
          </div>

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            <StepIndexSearchBar onSelect={handleSelectStepIndex} />
            <PWAInstallButton variant="header" />
            <div
              className={`flex shrink-0 items-center gap-2 whitespace-nowrap text-xs font-semibold ${
                marketMeta.status === 'live'
                  ? 'text-emerald-400'
                  : marketMeta.status === 'reconnecting'
                  ? 'text-amber-300'
                  : marketMeta.status === 'closed'
                  ? 'text-amber-400'
                  : 'text-slate-400'
              }`}
              title={
                marketMeta.updatedAt
                  ? `آخر تحديث: ${new Date(marketMeta.updatedAt).toLocaleTimeString('en-GB', {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    })}`
                  : undefined
              }
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  marketMeta.status === 'live'
                    ? 'animate-pulse bg-emerald-400'
                    : marketMeta.status === 'reconnecting'
                    ? 'animate-pulse bg-amber-400'
                    : marketMeta.status === 'error'
                    ? 'bg-rose-400'
                    : marketMeta.status === 'closed'
                    ? 'bg-amber-400'
                    : 'bg-slate-400'
                }`}
                aria-hidden="true"
              />
              <span>
                {isIsxAsset
                  ? 'إغلاق يومي (D1)'
                  : marketMeta.status === 'live'
                  ? 'مباشر'
                  : marketMeta.status === 'reconnecting'
                  ? 'إعادة اتصال'
                  : marketMeta.status === 'error'
                  ? marketMeta.statusLabel || 'تعذّر الاتصال'
                  : marketMeta.status === 'closed'
                  ? 'السوق مغلق'
                  : 'متأخر/محفوظ'}
              </span>
            </div>
          </div>
        </div>

        {/* Timeframes Bar: M1, M2, M3, M5, M15, H1, H4, D1 (horizontally scrollable on mobile) */}
        <div className="border-t border-slate-800/70 bg-[#0B101B]">
          <div className="mx-auto flex max-w-6xl items-center justify-between gap-2 px-4 py-2">
            <div
              className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto pb-0.5"
              role="tablist"
              aria-label="الأطر الزمنية"
            >
              {TIMEFRAMES.map((tf) => {
                const active = tf.id === timeframe;
                return (
                  <button
                    key={tf.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => handleSelectTimeframe(tf.id)}
                    className={`inline-flex min-h-[36px] min-w-[46px] shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-2.5 font-mono text-xs font-bold transition-colors ${
                      active
                        ? 'bg-gradient-to-l from-amber-500 to-yellow-500 text-slate-950 shadow-sm'
                        : 'border border-slate-800 bg-[#0F1523] text-slate-300 hover:border-amber-500/40 hover:text-white'
                    }`}
                  >
                    <span>{tf.label}</span>
                  </button>
                );
              })}
            </div>

            <div className="hidden shrink-0 items-center gap-2 font-mono text-xs sm:flex" dir="ltr">
              <span className="text-slate-400">
                {selectedAsset.displayName || selectedAsset.symbol}
              </span>
              <span className="font-bold tabular-nums text-amber-300">
                {isIsxAsset
                  ? hasCurrentPrice
                    ? `${formatPrice(currentPrice, selectedAsset.decimals)} IQD`
                    : 'إغلاق يومي (D1)'
                  : isSymbolUnavailable
                  ? '—'
                  : hasCurrentPrice
                  ? formatPrice(currentPrice, selectedAsset.decimals)
                  : 'جاري جلب السعر...'}
              </span>
            </div>
          </div>
        </div>
      </header>

      {/* Main Content Area */}
      <main className="mx-auto max-w-6xl space-y-4 px-4 pt-4">
        {!(activeTab === 'signals' && signalsSubTab === 'calendar') && (
          <EconomicNewsTicker
            calendar={economicCalendar}
            nowMs={nowMs}
            onOpenCalendar={() => {
              setActiveTab('signals');
              setSignalsSubTab('calendar');
            }}
          />
        )}

        {activeTab === 'home' && (
          <div className="space-y-4">
            <AssetSearchBar
              assets={SUPPORTED_ASSETS}
              selectedAsset={selectedAsset}
              onSelect={handleSelectSymbol}
              onSelectInstrument={handleSelectInstrument}
            />

            {isIsxAsset && (
              <div className="rounded-xl border border-teal-500/35 bg-teal-500/10 px-4 py-3 text-xs leading-relaxed text-teal-100">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <strong className="ml-1 font-bold text-teal-300">
                      {selectedAsset.nameAr} ({selectedAsset.symbol}) · أسهم العراق:
                    </strong>
                    <span>
                      {isLoadingIsx
                        ? 'جاري جلب آخر بيانات الإغلاق اليومي...'
                        : isxQuote && isxQuote.traded && isxQuote.close !== null
                        ? `إغلاق يومي ${formatPrice(isxQuote.close, selectedAsset.decimals)} د.ع (H: ${formatPrice(isxQuote.high ?? 0, selectedAsset.decimals)} · L: ${formatPrice(isxQuote.low ?? 0, selectedAsset.decimals)})${isxQuote.sessionDate ? ` · جلسة ${isxQuote.sessionDate}` : ''} — يعمل بنظام الإغلاق اليومي (D1).`
                        : isxQuote && isxQuote.available && !isxQuote.traded
                        ? `لم تُسجَّل صفقات تداول في آخر جلسة منشورة${isxQuote.sessionDate ? ` (${isxQuote.sessionDate})` : ''} — أسهم العراق تعمل على الإغلاق اليومي (D1).`
                        : 'ملاحظة: أسهم سوق العراق للأوراق المالية (ISX) تعمل على بيانات الإغلاق اليومي (D1) وليس البث اللحظي بالثواني.'}
                    </span>
                  </div>
                  {isxQuote?.sourceLabel && !isLoadingIsx && (
                    <span className="shrink-0 rounded-md border border-teal-400/30 bg-teal-500/15 px-2 py-0.5 text-[10px] font-semibold text-teal-200">
                      {isxQuote.sourceLabel}
                    </span>
                  )}
                </div>
              </div>
            )}

            {(isSymbolUnavailable || derivError) && !isIsxAsset && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-2.5 text-xs font-bold text-rose-200">
                <span>
                  {derivError || `الرمز غير متوفر حالياً (${selectedAsset.displayName || selectedAsset.symbol})`}
                </span>
                {isDerivAsset && (
                  <button
                    type="button"
                    onClick={() => setDerivReconnectNonce((n) => n + 1)}
                    className="rounded-lg border border-rose-400/50 bg-rose-500/20 px-3 py-1 text-[11px] font-bold text-white hover:bg-rose-500/35"
                  >
                    إعادة الاتصال
                  </button>
                )}
              </div>
            )}

            <LiveSignalCard
              currentPrice={currentPrice}
              engineValue={latestCandle?.engineValue ?? null}
              timeframe={timeframe}
              chartSignal={activeChartSignal}
              countdownText={countdownText}
              lastUpdatedLabel={lastUpdatedLabel}
              activeCandleLabel={latestCandle?.label}
              isLoading={isLoadingMarket && candles.length < 5}
              waitReason={activeSignalInfo.waitReason}
              isLiveFeed={marketMeta.source === 'live'}
              slopePct={latestCandle?.slopePct}
              asset={selectedAsset}
              liquidity={estimatedLiquidity}
            />

            <GoldPriceChart
              candles={enrichedCandles}
              isLive={isLive}
              isLoading={isLoadingMarket}
              onToggleLive={() => setIsLive((v) => !v)}
              onOpenAlertModal={() => setShowAlertModal(true)}
              connectionStatus={marketMeta.status}
              statusLabel={marketMeta.statusLabel}
              provider={marketMeta.provider}
              symbol={selectedAsset.displayName || selectedAsset.symbol}
              decimals={selectedAsset.decimals}
              timeframe={timeframe}
              countdownText={countdownText}
              momentumConfig={momentumConfig}
              superTrendConfig={superTrendConfig}
              superTrendSeries={superTrendSeries}
              signalDisplayMode={signalDisplayMode}
              onOpenIndicatorsModal={() => setShowIndicatorsModal(true)}
              onToggleAllIndicators={handleToggleAllIndicators}
              lastUpdatedLabel={lastUpdatedLabel}
            />

            {/* Bottom Action */}
            <div className="grid grid-cols-1 gap-3">
              <a
                href={whatsappUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-[52px] w-full items-center justify-center gap-2.5 rounded-xl bg-emerald-600 px-5 py-3 text-sm font-bold text-white shadow-lg shadow-emerald-600/10 transition-transform active:scale-[0.98] hover:bg-emerald-500"
              >
                <MessageCircle className="h-4.5 w-4.5" />
                <span>تواصل مع المطور (واتساب)</span>
              </a>
            </div>
          </div>
        )}

        {activeTab === 'chart' && (
          <div className="space-y-4">
            <AssetSearchBar
              assets={SUPPORTED_ASSETS}
              selectedAsset={selectedAsset}
              onSelect={handleSelectSymbol}
              onSelectInstrument={handleSelectInstrument}
            />

            {(isSymbolUnavailable || derivError) && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-2.5 text-xs font-bold text-rose-200">
                <span>
                  {derivError || `الرمز غير متوفر حالياً (${selectedAsset.displayName || selectedAsset.symbol})`}
                </span>
                {isDerivAsset && (
                  <button
                    type="button"
                    onClick={() => setDerivReconnectNonce((n) => n + 1)}
                    className="rounded-lg border border-rose-400/50 bg-rose-500/20 px-3 py-1 text-[11px] font-bold text-white hover:bg-rose-500/35"
                  >
                    إعادة الاتصال
                  </button>
                )}
              </div>
            )}

            <GoldPriceChart
              candles={enrichedCandles}
              isLive={isLive}
              isLoading={isLoadingMarket}
              onToggleLive={() => setIsLive((v) => !v)}
              onOpenAlertModal={() => setShowAlertModal(true)}
              expanded
              connectionStatus={marketMeta.status}
              statusLabel={marketMeta.statusLabel}
              provider={marketMeta.provider}
              symbol={selectedAsset.displayName || selectedAsset.symbol}
              decimals={selectedAsset.decimals}
              timeframe={timeframe}
              countdownText={countdownText}
              momentumConfig={momentumConfig}
              superTrendConfig={superTrendConfig}
              superTrendSeries={superTrendSeries}
              signalDisplayMode={signalDisplayMode}
              onOpenIndicatorsModal={() => setShowIndicatorsModal(true)}
              onToggleAllIndicators={handleToggleAllIndicators}
              lastUpdatedLabel={lastUpdatedLabel}
            />

            {isIsxAsset && (
              <div className="rounded-xl border border-teal-500/35 bg-teal-500/10 px-4 py-3 text-xs leading-relaxed text-teal-100">
                <strong className="ml-1 font-bold text-teal-300">
                  {selectedAsset.nameAr} ({selectedAsset.symbol}) · أسهم العراق:
                </strong>
                <span>
                  {isLoadingIsx
                    ? 'جاري جلب آخر بيانات الإغلاق اليومي...'
                    : isxQuote && isxQuote.traded && isxQuote.close !== null
                    ? `آخر إغلاق يومي: ${formatPrice(isxQuote.close, selectedAsset.decimals)} د.ع (أعلى: ${formatPrice(isxQuote.high ?? 0, selectedAsset.decimals)} · أدنى: ${formatPrice(isxQuote.low ?? 0, selectedAsset.decimals)})${isxQuote.sessionDate ? ` · ${isxQuote.sessionDate}` : ''} — راجع تبويب «الإشارات» لعرض النقاط المحورية اليومية.`
                    : 'ملاحظة: أسهم سوق العراق للأوراق المالية (ISX) تعمل على بيانات الإغلاق اليومي (D1) وليس البث اللحظي بالثواني.'}
                </span>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded-xl border border-slate-800 bg-[#0F1523] p-3.5">
                <span className="block text-[11px] text-slate-400">السعر الحالي</span>
                <span
                  className={`mt-1 block font-mono font-bold tabular-nums ${
                    hasCurrentPrice ? 'text-base text-blue-400' : 'text-xs text-amber-300'
                  }`}
                  dir={hasCurrentPrice ? 'ltr' : 'rtl'}
                >
                  {hasCurrentPrice
                    ? formatPrice(currentPrice, selectedAsset.decimals)
                    : isIsxAsset
                    ? 'إغلاق يومي (D1)'
                    : 'جاري جلب السعر...'}
                </span>
              </div>
              <div className="rounded-xl border border-slate-800 bg-[#0F1523] p-3.5">
                <span className="block text-[11px] text-slate-400">
                  {superTrendConfig.enabled && activeSignalInfo.stopLoss !== null
                    ? 'ستوب لوز (SL)'
                    : 'إغلاق الشمعة'}
                </span>
                <span
                  className={`mt-1 block font-mono text-base font-bold tabular-nums ${
                    superTrendConfig.enabled && activeSignalInfo.stopLoss !== null
                      ? 'text-rose-400'
                      : 'text-blue-300'
                  }`}
                  dir="ltr"
                >
                  {superTrendConfig.enabled && activeSignalInfo.stopLoss !== null
                    ? formatPrice(activeSignalInfo.stopLoss, selectedAsset.decimals)
                    : countdownText}
                </span>
              </div>
              <div className="rounded-xl border border-slate-800 bg-[#0F1523] p-3.5">
                <span className="block text-[11px] text-slate-400">
                  إشارة الفريم ({timeframe})
                </span>
                <span
                  className={`mt-1 block text-sm font-bold ${
                    activeSignalInfo.state === 'wait'
                      ? 'text-amber-300'
                      : activeSignalInfo.state === 'sell'
                      ? 'text-rose-400'
                      : 'text-emerald-400'
                  }`}
                >
                  {activeSignalInfo.state === 'wait'
                    ? 'انتظار (WAIT)'
                    : activeSignalInfo.state === 'sell'
                    ? 'بيع (SELL)'
                    : 'شراء (BUY)'}
                </span>
              </div>
              <div className="rounded-xl border border-slate-800 bg-[#0F1523] p-3.5">
                <span className="block text-[11px] text-slate-400">قوة الزخم</span>
                <span className="mt-1 block font-mono text-base font-bold tabular-nums text-amber-400">
                  {activeSignalInfo.state === 'wait'
                    ? Math.min(55, Math.max(25, Math.round(32 + Math.abs(latestCandle?.slopePct ?? 0.08) * 160)))
                    : Math.min(96, Math.max(52, Math.round(58 + Math.abs(latestCandle?.slopePct ?? 0.08) * 320)))}
                  %
                </span>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'signals' && (
          <div className="space-y-4">
            {/* Sub-tab Switcher: Daily Pivot Points | Economic Calendar */}
            <div
              className="grid grid-cols-2 gap-1.5 rounded-xl border border-slate-800 bg-[#0F1523] p-1"
              role="tablist"
              aria-label="أقسام التحليل والأخبار"
            >
              <button
                type="button"
                role="tab"
                aria-selected={signalsSubTab === 'pivots'}
                onClick={() => setSignalsSubTab('pivots')}
                className={`inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg text-xs font-bold transition-colors ${
                  signalsSubTab === 'pivots'
                    ? 'bg-gradient-to-l from-amber-500 to-yellow-500 text-slate-950'
                    : 'text-slate-300 hover:bg-slate-800/70 hover:text-white'
                }`}
              >
                <Target className="h-4 w-4" />
                <span>النقاط المحورية</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={signalsSubTab === 'calendar'}
                onClick={() => setSignalsSubTab('calendar')}
                className={`inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg text-xs font-bold transition-colors ${
                  signalsSubTab === 'calendar'
                    ? 'bg-gradient-to-l from-amber-500 to-yellow-500 text-slate-950'
                    : 'text-slate-300 hover:bg-slate-800/70 hover:text-white'
                }`}
              >
                <Calendar className="h-4 w-4" />
                <span>التقويم الاقتصادي</span>
              </button>
            </div>

            {signalsSubTab === 'pivots' ? (
              <div className="space-y-4">
                <AssetSearchBar
                  assets={SUPPORTED_ASSETS}
                  selectedAsset={selectedAsset}
                  onSelect={handleSelectSymbol}
                  onSelectInstrument={handleSelectInstrument}
                />
                {derivError && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-2.5 text-xs font-bold text-rose-200">
                    <span>{derivError}</span>
                    {isDerivAsset && (
                      <button
                        type="button"
                        onClick={() => setDerivReconnectNonce((n) => n + 1)}
                        className="rounded-lg border border-rose-400/50 bg-rose-500/20 px-3 py-1 text-[11px] font-bold text-white hover:bg-rose-500/35"
                      >
                        إعادة الاتصال
                      </button>
                    )}
                  </div>
                )}
                <TabErrorBoundary fallbackTitle="جاري تحميل النقاط المحورية...">
                  <PivotPointsTab
                    candles={enrichedCandles}
                    asset={selectedAsset}
                    timeframe={timeframe}
                    livePrice={currentPrice}
                    lastUpdatedLabel={lastUpdatedLabel}
                    highImpactWarning={highImpactWarning}
                    nowMs={nowMs}
                    onOpenCalendar={() => setSignalsSubTab('calendar')}
                    externalDailyOhlc={isIsxAsset ? isxDailyOhlc : derivDailyOhlc}
                    isSymbolUnavailable={isSymbolUnavailable}
                    isxQuote={isIsxAsset ? isxQuote : null}
                    isLoadingIsx={isIsxAsset ? isLoadingIsx : false}
                    onRefreshIsx={
                      isIsxAsset ? () => fetchIsxDailyQuote(selectedAsset.symbol, true) : undefined
                    }
                  />
                </TabErrorBoundary>
              </div>
            ) : (
              <EconomicCalendarView
                calendar={economicCalendar}
                isLoading={isLoadingCalendar}
                nowMs={nowMs}
                onRefresh={() => fetchEconomicCalendar(true)}
              />
            )}
          </div>
        )}

        {activeTab === 'subscription' && (
          <section className="rounded-2xl border border-slate-800 bg-[#0F1523] p-5">
            <SubscriptionPanel settings={settings} />
          </section>
        )}

        {activeTab === 'account' && (
          <AccountTabView
            rules={rules}
            onToggleRule={(id) =>
              setRules((prev) =>
                prev.map((r) => (r.id === id ? { ...r, enabled: !r.enabled } : r))
              )
            }
            onDeleteRule={(id) =>
              setRules((prev) => prev.filter((r) => r.id !== id))
            }
            onOpenAdmin={openAdmin}
            whatsappUrl={whatsappUrl}
          />
        )}
      </main>

      {/* Fixed Bottom Navigation Bar (5 Tabs) */}
      <nav
        aria-label="التنقل السفلي"
        className="fixed bottom-0 left-0 right-0 z-40 border-t border-slate-800/90 bg-[#090D16]/95 backdrop-blur-md"
      >
        <div className="mx-auto grid h-16 max-w-6xl grid-cols-5 items-center px-1">
          {NAV_TABS.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`flex min-h-[52px] flex-col items-center justify-center gap-1 rounded-lg transition-colors ${
                  active ? 'text-amber-400' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Icon className="h-5 w-5" />
                <span className="whitespace-nowrap text-[11px] font-semibold">
                  {tab.label}
                </span>
              </button>
            );
          })}
        </div>
      </nav>

      {/* Create Alert Modal */}
      {showAlertModal && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 backdrop-blur-xs sm:items-center sm:p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-t-3xl border border-slate-700 bg-[#0F1523] p-5 shadow-2xl sm:rounded-2xl">
            <div className="mx-auto mb-3 h-1.5 w-10 rounded-full bg-slate-700 sm:hidden" aria-hidden="true" />
            <div className="mb-4 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Bell className="h-4 w-4 text-amber-400" />
                <h2 className="text-base font-bold text-white">
                  إنشاء تنبيه على {selectedAsset.symbol}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setShowAlertModal(false)}
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-800 hover:text-white"
                aria-label="إغلاق"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleSaveAlert} className="space-y-4">
              <label className="block text-xs">
                <span className="mb-1.5 block font-semibold text-slate-300">
                  نوع التنبيه ({timeframe})
                </span>
                <select
                  value={alertCondition}
                  onChange={(e) => setAlertCondition(e.target.value as AlertCondition)}
                  className="w-full rounded-xl border border-slate-700 bg-[#0B101B] px-3 py-2.5 text-xs text-white focus:border-amber-400 focus:outline-none"
                >
                  <option value="signal_flip">تغيّر اتجاه إشارة الرادار المباشرة</option>
                  <option value="price_cross_above">اختراق السعر أعلى خط الاتجاه الذكي</option>
                  <option value="price_cross_below">كسر السعر أسفل خط الاتجاه الذكي</option>
                  <option value="price_target">وصول السعر إلى مستوى محدد</option>
                </select>
              </label>

              {alertCondition === 'price_target' && (
                <label className="block text-xs">
                  <span className="mb-1.5 block font-semibold text-slate-300">
                    المستوى السعري
                  </span>
                  <input
                    type="number"
                    step={selectedAsset.decimals >= 5 ? '0.00001' : selectedAsset.decimals === 3 ? '0.001' : '0.01'}
                    required
                    value={alertTarget}
                    onChange={(e) => setAlertTarget(e.target.value)}
                    dir="ltr"
                    className="w-full rounded-xl border border-slate-700 bg-[#0B101B] px-3 py-2.5 font-mono text-xs text-white focus:border-amber-400 focus:outline-none"
                  />
                </label>
              )}

              <label className="block text-xs">
                <span className="mb-1.5 block font-semibold text-slate-300">
                  ملاحظة اختيارية
                </span>
                <input
                  type="text"
                  value={alertNote}
                  onChange={(e) => setAlertNote(e.target.value)}
                  placeholder="مثال: مراقبة الهدف الأول"
                  className="w-full rounded-xl border border-slate-700 bg-[#0B101B] px-3 py-2.5 text-xs text-white placeholder:text-slate-500 focus:border-amber-400 focus:outline-none"
                />
              </label>

              <div className="flex gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={() => setShowAlertModal(false)}
                  className="min-h-[44px] flex-1 rounded-xl border border-slate-700 bg-slate-800 px-4 text-xs font-semibold text-slate-200 hover:bg-slate-700"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  className="min-h-[44px] flex-1 rounded-xl bg-gradient-to-l from-amber-500 to-yellow-500 px-4 text-xs font-bold text-slate-950 hover:from-amber-400 hover:to-yellow-400"
                >
                  حفظ التنبيه
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Indicators Settings Modal (SuperTrend + Fast Momentum) */}
      {showIndicatorsModal && (
        <IndicatorsModal
          momentumConfig={momentumConfig}
          onChangeMomentum={setMomentumConfig}
          superTrendConfig={superTrendConfig}
          onChangeSuperTrend={setSuperTrendConfig}
          signalDisplayMode={signalDisplayMode}
          onChangeSignalDisplayMode={setSignalDisplayMode}
          onClose={() => setShowIndicatorsModal(false)}
        />
      )}

      {/* Offline Status Indicator */}
      <OfflineIndicator />

      {/* Subtle Toast Notification */}
      {toastMsg && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-20 left-4 right-4 z-50 mx-auto max-w-sm rounded-xl border border-amber-500/40 bg-[#0F1523]/95 px-4 py-3 text-center text-xs font-semibold text-amber-300 shadow-xl backdrop-blur-sm"
        >
          {toastMsg}
        </div>
      )}
    </div>
  );
}
