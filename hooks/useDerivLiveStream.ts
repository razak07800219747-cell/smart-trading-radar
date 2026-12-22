import { useEffect, useRef } from 'react';
import type {
  CandlePoint,
  MarketAsset,
  MarketConnectionStatus,
  TimeframeId,
} from '../types/market';
import {
  formatCandleLabel,
  getTimeframeDurationMs,
} from '../data/marketFeed';
import {
  getUtcDayKey,
  writeCachedDailyOhlc,
  type PreviousDayOhlc,
} from '../utils/pivotPoints';
import {
  isDerivSymbolCode,
  resolveCanonicalDerivSymbol,
} from '../utils/derivStepIndices';

interface UseDerivLiveStreamParams {
  asset: MarketAsset;
  timeframe: TimeframeId;
  enabled: boolean;
  reconnectNonce?: number;
  onCandles: (candles: CandlePoint[]) => void;
  onMeta: (meta: {
    source: 'live' | 'demo';
    status: MarketConnectionStatus;
    statusLabel: string;
    marketOpen: boolean;
    updatedAt: string;
  }) => void;
  onDailyOhlc?: (ohlc: PreviousDayOhlc | null) => void;
  onLivePrice?: (price: number, timestampMs: number) => void;
  onDecimals?: (decimals: number) => void;
  onUnavailable?: (unavailable: boolean) => void;
  onError?: (message: string | null) => void;
}

interface DerivCandle {
  epoch: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

const DERIV_APP_IDS = ['1089', '1000', '66362'];

function timeframeToGranularity(tf: TimeframeId): number {
  switch (tf) {
    case 'M1':
      return 60;
    case 'M2':
      return 120;
    case 'M3':
      return 180;
    case 'M5':
      return 300;
    case 'M15':
      return 900;
    case 'H1':
      return 3600;
    case 'H4':
      return 14400;
    case 'D1':
      return 86400;
    default:
      return 900;
  }
}

function inferDecimals(candles: DerivCandle[], fallback: number): number {
  const sample = candles[candles.length - 1]?.close;
  if (typeof sample !== 'number' || !Number.isFinite(sample)) return fallback;
  const str = String(sample);
  const dot = str.indexOf('.');
  if (dot === -1) return 0;
  return Math.min(5, Math.max(0, str.length - dot - 1));
}

function mapDerivCandles(
  raw: DerivCandle[],
  tf: TimeframeId,
  decimals: number
): CandlePoint[] {
  const stepMs = getTimeframeDurationMs(tf);
  return raw
    .filter(
      (c) =>
        typeof c.epoch === 'number' &&
        Number.isFinite(c.open) &&
        Number.isFinite(c.high) &&
        Number.isFinite(c.low) &&
        Number.isFinite(c.close)
    )
    .slice(-300)
    .map((c) => {
      const ts = c.epoch * 1000;
      const bucketTs = Math.floor(ts / stepMs) * stepMs;
      return {
        timestamp: bucketTs,
        label: formatCandleLabel(bucketTs, tf),
        open: Number(c.open.toFixed(decimals)),
        high: Number(c.high.toFixed(decimals)),
        low: Number(c.low.toFixed(decimals)),
        close: Number(c.close.toFixed(decimals)),
        volume: 100,
      };
    });
}

export function useDerivLiveStream({
  asset,
  timeframe,
  enabled,
  reconnectNonce = 0,
  onCandles,
  onMeta,
  onDailyOhlc,
  onLivePrice,
  onDecimals,
  onUnavailable,
  onError,
}: UseDerivLiveStreamParams): void {
  const callbacksRef = useRef({
    onCandles,
    onMeta,
    onDailyOhlc,
    onLivePrice,
    onDecimals,
    onUnavailable,
    onError,
  });
  callbacksRef.current = {
    onCandles,
    onMeta,
    onDailyOhlc,
    onLivePrice,
    onDecimals,
    onUnavailable,
    onError,
  };

  useEffect(() => {
    const canonicalSymbol = resolveCanonicalDerivSymbol(asset.symbol);
    const isDeriv = asset.kind === 'deriv' || isDerivSymbolCode(canonicalSymbol);
    if (!enabled || !isDeriv) return;

    let cancelled = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let appIdIdx = 0;
    let backoffMs = 1000;
    let candlesBuffer: CandlePoint[] = [];
    let resolvedDecimals = asset.decimals;
    let lastSubscribedSymbol = '';
    let lastSubscribedGranularity = 0;
    let dailyOhlcFetched = false;

    const granularity = timeframeToGranularity(timeframe);

    const cleanupSocket = () => {
      if (pingTimer !== null) {
        window.clearInterval(pingTimer);
        pingTimer = null;
      }
      if (socket) {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onclose = null;
        socket.onerror = null;
        try {
          socket.close();
        } catch {
          // Ignore
        }
        socket = null;
      }
    };

    const scheduleReconnect = () => {
      if (cancelled || reconnectTimer !== null) return;
      const delay = backoffMs;
      backoffMs = Math.min(15000, Math.round(backoffMs * 1.5));
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    };

    const requestHistoryAndSubscribe = (ws: WebSocket) => {
      if (lastSubscribedSymbol && lastSubscribedSymbol !== canonicalSymbol) {
        try {
          ws.send(JSON.stringify({ forget_all: 'ticks' }));
          ws.send(JSON.stringify({ forget_all: 'candles' }));
        } catch {
          // Ignore
        }
      }

      lastSubscribedSymbol = canonicalSymbol;
      lastSubscribedGranularity = granularity;

      try {
        ws.send(
          JSON.stringify({
            ticks_history: canonicalSymbol,
            adjust_start_time: 1,
            count: 260,
            end: 'latest',
            style: 'candles',
            granularity,
            subscribe: 1,
          })
        );
      } catch {
        // Ignore
      }

      if (!dailyOhlcFetched) {
        dailyOhlcFetched = true;
        try {
          ws.send(
            JSON.stringify({
              ticks_history: canonicalSymbol,
              adjust_start_time: 1,
              count: 3,
              end: 'latest',
              style: 'candles',
              granularity: 86400,
              req_id: 'daily_ohlc',
            })
          );
        } catch {
          // Ignore
        }
      }
    };

    const connect = () => {
      if (cancelled) return;
      cleanupSocket();

      const appId = DERIV_APP_IDS[appIdIdx % DERIV_APP_IDS.length];
      callbacksRef.current.onMeta({
        source: 'demo',
        status: 'reconnecting',
        statusLabel: 'إعادة اتصال',
        marketOpen: true,
        updatedAt: new Date().toISOString(),
      });

      try {
        socket = new WebSocket(
          `wss://ws.derivws.com/websockets/v3?app_id=${encodeURIComponent(appId)}`
        );
      } catch {
        appIdIdx += 1;
        scheduleReconnect();
        return;
      }

      const activeSocket = socket;

      activeSocket.onopen = () => {
        if (cancelled || socket !== activeSocket) return;
        backoffMs = 1000;
        callbacksRef.current.onError?.(null);
        requestHistoryAndSubscribe(activeSocket);

        pingTimer = window.setInterval(() => {
          if (activeSocket.readyState === WebSocket.OPEN) {
            try {
              activeSocket.send(JSON.stringify({ ping: 1 }));
            } catch {
              // Ignore
            }
          }
        }, 25000);
      };

      activeSocket.onmessage = (event) => {
        if (cancelled || socket !== activeSocket) return;
        try {
          const msg = JSON.parse(String(event.data)) as {
            msg_type?: string;
            req_id?: string;
            error?: { message?: string; code?: string };
            candles?: DerivCandle[];
            ohlc?: {
              epoch?: number;
              open?: string | number;
              high?: string | number;
              low?: string | number;
              close?: string | number;
              granularity?: number;
            };
          };

          if (msg.error) {
            const code = msg.error.code || '';
            if (code === 'MarketIsClosed') {
              callbacksRef.current.onMeta({
                source: 'demo',
                status: 'closed',
                statusLabel: 'السوق مغلق',
                marketOpen: false,
                updatedAt: new Date().toISOString(),
              });
              return;
            }
            if (msg.req_id !== 'daily_ohlc') {
              callbacksRef.current.onUnavailable?.(true);
              callbacksRef.current.onError?.(
                msg.error.message || `تعذر جلب بيانات ${canonicalSymbol} من Deriv`
              );
            }
            return;
          }

          if (msg.req_id === 'daily_ohlc' && Array.isArray(msg.candles) && msg.candles.length >= 2) {
            const prevDay = msg.candles[msg.candles.length - 2];
            const high = Number(prevDay.high);
            const low = Number(prevDay.low);
            const close = Number(prevDay.close);
            if (Number.isFinite(high) && Number.isFinite(low) && Number.isFinite(close)) {
              const marketDayKey = getUtcDayKey(Date.now());
              const entry: PreviousDayOhlc = {
                symbol: canonicalSymbol,
                marketDayKey,
                sessionDateKey: getUtcDayKey(prevDay.epoch * 1000),
                high,
                low,
                close,
                source: 'deriv',
                fetchedAt: Date.now(),
              };
              writeCachedDailyOhlc(entry);
              callbacksRef.current.onDailyOhlc?.(entry);
            }
            return;
          }

          if (msg.msg_type === 'candles' && Array.isArray(msg.candles)) {
            resolvedDecimals = inferDecimals(msg.candles, asset.decimals);
            callbacksRef.current.onDecimals?.(resolvedDecimals);
            candlesBuffer = mapDerivCandles(msg.candles, timeframe, resolvedDecimals);
            callbacksRef.current.onUnavailable?.(false);
            callbacksRef.current.onError?.(null);
            callbacksRef.current.onCandles(candlesBuffer);

            const last = candlesBuffer[candlesBuffer.length - 1];
            const nowIso = new Date().toISOString();
            if (last) {
              callbacksRef.current.onLivePrice?.(last.close, Date.now());
            }
            callbacksRef.current.onMeta({
              source: 'live',
              status: 'live',
              statusLabel: 'مباشر',
              marketOpen: true,
              updatedAt: nowIso,
            });
            return;
          }

          if (msg.msg_type === 'ohlc' && msg.ohlc) {
            const gran = Number(msg.ohlc.granularity || granularity);
            if (gran !== lastSubscribedGranularity) return;

            const epoch = Number(msg.ohlc.epoch);
            const open = Number(msg.ohlc.open);
            const high = Number(msg.ohlc.high);
            const low = Number(msg.ohlc.low);
            const close = Number(msg.ohlc.close);
            if (
              !Number.isFinite(epoch) ||
              !Number.isFinite(open) ||
              !Number.isFinite(high) ||
              !Number.isFinite(low) ||
              !Number.isFinite(close)
            ) {
              return;
            }

            const stepMs = getTimeframeDurationMs(timeframe);
            const bucketTs = Math.floor((epoch * 1000) / stepMs) * stepMs;
            const updatedPoint: CandlePoint = {
              timestamp: bucketTs,
              label: formatCandleLabel(bucketTs, timeframe),
              open: Number(open.toFixed(resolvedDecimals)),
              high: Number(high.toFixed(resolvedDecimals)),
              low: Number(low.toFixed(resolvedDecimals)),
              close: Number(close.toFixed(resolvedDecimals)),
              volume: 100,
            };

            const next = candlesBuffer.slice();
            const idx = next.findIndex((c) => c.timestamp === bucketTs);
            if (idx >= 0) {
              next[idx] = updatedPoint;
            } else {
              next.push(updatedPoint);
              if (next.length > 300) next.shift();
            }
            candlesBuffer = next;

            callbacksRef.current.onUnavailable?.(false);
            callbacksRef.current.onError?.(null);
            callbacksRef.current.onCandles(candlesBuffer);
            callbacksRef.current.onLivePrice?.(updatedPoint.close, Date.now());
            callbacksRef.current.onMeta({
              source: 'live',
              status: 'live',
              statusLabel: 'مباشر',
              marketOpen: true,
              updatedAt: new Date().toISOString(),
            });
          }
        } catch {
          // Ignore malformed frame
        }
      };

      activeSocket.onclose = () => {
        if (cancelled || socket !== activeSocket) return;
        appIdIdx += 1;
        callbacksRef.current.onMeta({
          source: candlesBuffer.length > 0 ? 'live' : 'demo',
          status: 'reconnecting',
          statusLabel: 'إعادة اتصال',
          marketOpen: true,
          updatedAt: new Date().toISOString(),
        });
        scheduleReconnect();
      };

      activeSocket.onerror = () => {
        if (activeSocket.readyState !== WebSocket.CLOSED) {
          try {
            activeSocket.close();
          } catch {
            // Ignore
          }
        }
      };
    };

    connect();

    return () => {
      cancelled = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      cleanupSocket();
    };
  }, [asset.symbol, asset.kind, asset.decimals, timeframe, enabled, reconnectNonce]);
}
