/**
 * useDriverTracking — streams driver GPS position to Supabase Realtime.
 *
 * Architecture:
 *  • GPS watchPosition fires every ~1 second (high accuracy)
 *  • Each position is:
 *     1. Validated (anti-teleport, speed sanity check)
 *     2. Broadcast on Supabase Realtime channel `driver:{dealId}`
 *     3. Upserted into `vehicle_locations` table (for persistence / client query on load)
 *  • History saved to `shipment_tracking_history` every HISTORY_INTERVAL_MS
 *  • Driver status (driving / loading / resting / etc.) is broadcast instantly on change
 */

import { useState, useCallback, useRef, useEffect } from "react";
import { supabase } from "@/integrations/supabase/client";

/* ── Constants ────────────────────────────────────────────────────────────── */
const MAX_SPEED_KMH      = 200;   // above this → GPS jump, discard
const MAX_JUMP_M         = 800;   // max metres between updates (1s interval)
const HISTORY_INTERVAL_MS = 10_000; // save to history every 10 s

export type DriverStatus =
  | "driving" | "loading" | "unloading"
  | "resting" | "customs" | "break"
  | "problem" | "idle";

export interface LocationPayload {
  lat:       number;
  lng:       number;
  speed:     number;  // km/h
  heading:   number;  // degrees
  accuracy:  number;  // metres
  battery?:  number;  // 0-100 %
  timestamp: number;  // epoch ms
  status:    DriverStatus;
}

/* ── Haversine distance in metres ─────────────────────────────────────────── */
function distM(
  lat1: number, lng1: number,
  lat2: number, lng2: number,
): number {
  const R = 6_371_000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180)
    * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/* ── Driver status labels for UI ─────────────────────────────────────────── */
export const DRIVER_STATUS_LABELS: Record<DriverStatus, { ru: string; uz: string; en: string; color: string }> = {
  driving:   { ru: "В пути",           uz: "Harakatda",      en: "Driving",          color: "text-green-600" },
  loading:   { ru: "Погрузка",         uz: "Yuklash",        en: "Loading",          color: "text-blue-600" },
  unloading: { ru: "Разгрузка",        uz: "Tushirish",      en: "Unloading",        color: "text-cyan-600" },
  resting:   { ru: "Отдых / Сон",      uz: "Dam olish",      en: "Resting / Sleep",  color: "text-purple-600" },
  customs:   { ru: "Таможня",          uz: "Bojxona",        en: "At customs",       color: "text-yellow-700" },
  break:     { ru: "Перерыв",          uz: "Tanaffus",       en: "On break",         color: "text-orange-600" },
  problem:   { ru: "Проблема!",        uz: "Muammo!",        en: "Problem!",         color: "text-red-600" },
  idle:      { ru: "Ожидание",         uz: "Kutish",         en: "Idle",             color: "text-gray-500" },
};

/* ── Hook ─────────────────────────────────────────────────────────────────── */
export function useDriverTracking(
  dealId:   string | undefined,
  userId:   string | undefined,
  autoStart = false,
) {
  const [isTracking, setIsTracking]   = useState(false);
  const [status, setStatus]           = useState<DriverStatus>("idle");
  const [lastLocation, setLastLocation] = useState<LocationPayload | null>(null);
  const [error, setError]             = useState<string | null>(null);

  const watchIdRef       = useRef<number | null>(null);
  const channelRef       = useRef<ReturnType<typeof supabase.channel> | null>(null);
  const lastPosRef       = useRef<GeolocationPosition | null>(null);
  const lastHistoryRef   = useRef<number>(0);
  const statusRef        = useRef<DriverStatus>("idle");

  /* Keep statusRef in sync */
  useEffect(() => { statusRef.current = status; }, [status]);

  /* ── Channel setup ────────────────────────────────────────────── */
  const setupChannel = useCallback(() => {
    if (!dealId) return;
    if (channelRef.current) supabase.removeChannel(channelRef.current);

    channelRef.current = supabase.channel(`driver:${dealId}`, {
      config: { broadcast: { self: false } },
    });
    channelRef.current.subscribe();
  }, [dealId]);

  /* ── Broadcast + persist position ───────────────────────────────── */
  const broadcastPosition = useCallback(async (payload: LocationPayload) => {
    // 1. Realtime broadcast (sub-second for clients)
    channelRef.current?.send({
      type:  "broadcast",
      event: "location",
      payload,
    });

    if (!userId || !dealId) return;

    // 2. Upsert into vehicle_locations (latest position, for cold-start)
    await supabase.from("vehicle_locations").upsert({
      deal_id:   dealId,
      driver_id: userId,
      lat:       payload.lat,
      lng:       payload.lng,
      speed:     payload.speed,
      heading:   payload.heading,
      accuracy:  payload.accuracy,
      status:    payload.status,
      updated_at: new Date().toISOString(),
    }, { onConflict: "deal_id" });

    // 3. History row every HISTORY_INTERVAL_MS
    const now = Date.now();
    if (now - lastHistoryRef.current > HISTORY_INTERVAL_MS) {
      lastHistoryRef.current = now;
      await supabase.from("shipment_tracking_history").insert({
        deal_id:    dealId,
        driver_id:  userId,
        lat:        payload.lat,
        lng:        payload.lng,
        speed:      payload.speed,
        heading:    payload.heading,
        status:     payload.status,
        recorded_at: new Date().toISOString(),
      });
    }
  }, [dealId, userId]);

  /* ── GPS success handler ─────────────────────────────────────────── */
  const onPosition = useCallback((pos: GeolocationPosition) => {
    const { latitude: lat, longitude: lng, speed, heading, accuracy } = pos.coords;
    const speedKmh = speed != null ? speed * 3.6 : 0;

    // Anti-teleport / jump filter
    if (lastPosRef.current) {
      const prev = lastPosRef.current.coords;
      const dtMs = pos.timestamp - lastPosRef.current.timestamp;
      const dm   = distM(prev.latitude, prev.longitude, lat, lng);
      const velKmh = dtMs > 0 ? (dm / dtMs) * 3_600_000 : 0;

      if (dm > MAX_JUMP_M || velKmh > MAX_SPEED_KMH) {
        console.warn("[DriverTracking] GPS jump discarded:", { dm, velKmh });
        return; // discard
      }
    }
    lastPosRef.current = pos;

    const payload: LocationPayload = {
      lat,
      lng,
      speed:     Math.round(speedKmh),
      heading:   heading ?? 0,
      accuracy:  Math.round(accuracy),
      timestamp: pos.timestamp,
      status:    statusRef.current,
    };

    setLastLocation(payload);
    broadcastPosition(payload);
  }, [broadcastPosition]);

  /* ── Start tracking ─────────────────────────────────────────────── */
  const startTracking = useCallback(() => {
    if (!navigator.geolocation) {
      setError("Geolocation not supported");
      return;
    }
    setIsTracking(true);
    setError(null);
    setupChannel();
    lastHistoryRef.current = 0;

    watchIdRef.current = navigator.geolocation.watchPosition(
      onPosition,
      err => {
        console.error("[DriverTracking] GPS error:", err);
        setError(err.message);
      },
      {
        enableHighAccuracy: true,
        timeout:            5000,
        maximumAge:         1000,
      }
    );
  }, [setupChannel, onPosition]);

  /* ── Stop tracking ─────────────────────────────────────────────── */
  const stopTracking = useCallback(() => {
    if (watchIdRef.current !== null) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
    if (channelRef.current) {
      supabase.removeChannel(channelRef.current);
      channelRef.current = null;
    }
    setIsTracking(false);
  }, []);

  /* ── Change status ────────────────────────────────────────────── */
  const changeStatus = useCallback(async (newStatus: DriverStatus) => {
    setStatus(newStatus);
    // Broadcast status change immediately
    channelRef.current?.send({
      type:  "broadcast",
      event: "status",
      payload: { status: newStatus, timestamp: Date.now() },
    });
    // Log status change to DB
    if (dealId && userId) {
      await supabase.from("driver_status_log").insert({
        deal_id:    dealId,
        driver_id:  userId,
        status:     newStatus,
        logged_at:  new Date().toISOString(),
      });
    }
  }, [dealId, userId]);

  /* Auto-start */
  useEffect(() => {
    if (autoStart && dealId && userId) startTracking();
    return () => stopTracking();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStart, dealId, userId]);

  return {
    isTracking,
    status,
    lastLocation,
    error,
    startTracking,
    stopTracking,
    changeStatus,
  };
}
