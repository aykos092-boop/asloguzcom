import { useState, useEffect } from "react";
import { supabase } from "@/integrations/supabase/client";
import { useLanguage } from "@/contexts/LanguageContext";
import { useClientTracking } from "@/hooks/useClientTracking";
import { DRIVER_STATUS_LABELS } from "@/hooks/useDriverTracking";
import { MAPBOX_CONFIG } from "@/config/mapbox";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { LiveMap } from "./LiveMap";
import {
  Loader2,
  Package,
  MapPin,
  Clock,
  Truck,
  CheckCircle,
  Navigation,
  Phone,
  MessageSquare,
  Wifi,
  WifiOff,
} from "lucide-react";

interface Deal {
  id: string;
  status: string;
  agreed_price: number;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  carrier_id: string;
  order?: {
    pickup_address: string;
    delivery_address: string;
    cargo_type: string;
    weight: number;
  };
  carrier_profile?: {
    full_name: string | null;
    phone: string | null;
  };
}

const statusConfig = {
  pending:    { labelKey: "tracking.status.pending",    color: "bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400", progress: 10 },
  accepted:   { labelKey: "tracking.status.accepted",   color: "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400",         progress: 25 },
  in_transit: { labelKey: "tracking.status.in_transit", color: "bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-400", progress: 60 },
  delivered:  { labelKey: "tracking.status.delivered",  color: "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400",     progress: 100 },
  cancelled:  { labelKey: "tracking.status.cancelled",  color: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",             progress: 0 },
};

interface ClientTrackingPanelProps {
  dealId: string;
}

/** Geocode an address directly via Mapbox Geocoding API — no Edge Function needed */
const geocodeWithMapbox = async (address: string): Promise<{ lat: number; lng: number } | null> => {
  try {
    const encoded = encodeURIComponent(address);
    const res = await fetch(
      `https://api.mapbox.com/geocoding/v5/mapbox.places/${encoded}.json` +
      `?access_token=${MAPBOX_CONFIG.accessToken}` +
      `&language=ru&country=uz,kz,kg,tj,tm,ru,af&limit=1&types=place,address,poi,region`,
    );
    if (!res.ok) return null;
    const data = await res.json();
    const f = data.features?.[0];
    if (!f) return null;
    return { lng: f.center[0], lat: f.center[1] };
  } catch {
    return null;
  }
};

export const ClientTrackingPanel = ({ dealId }: ClientTrackingPanelProps) => {
  const { t, language } = useLanguage();
  const [deal, setDeal] = useState<Deal | null>(null);
  const [loading, setLoading] = useState(true);
  const [pickupCoords, setPickupCoords]   = useState<{ lat: number; lon: number } | undefined>();
  const [deliveryCoords, setDeliveryCoords] = useState<{ lat: number; lon: number } | undefined>();

  // ── Real-time driver tracking via Supabase Realtime ────────────────────────
  const deliveryLatLng = deliveryCoords
    ? { lat: deliveryCoords.lat, lng: deliveryCoords.lon }
    : null;
  const tracking = useClientTracking(dealId, deliveryLatLng);

  // ── Fetch deal + carrier profile ───────────────────────────────────────────
  useEffect(() => {
    const fetchDeal = async () => {
      const { data, error } = await supabase
        .from("deals")
        .select(`
          *,
          order:orders!order_id (
            pickup_address,
            delivery_address,
            cargo_type,
            weight
          )
        `)
        .eq("id", dealId)
        .single();

      if (error) {
        console.error("Error fetching deal:", error);
        setLoading(false);
        return;
      }

      const dealData: Deal = {
        ...data,
        order: data.order,
        carrier_profile: undefined,
      };

      if (data.carrier_id) {
        const { data: profile } = await supabase
          .from("profiles")
          .select("full_name, phone")
          .eq("user_id", data.carrier_id)
          .single();
        dealData.carrier_profile = profile || undefined;
      }

      setDeal(dealData);
      setLoading(false);

      // Geocode addresses via Mapbox (no Edge Function)
      if (dealData.order?.pickup_address) {
        geocodeWithMapbox(dealData.order.pickup_address).then(coords => {
          if (coords) setPickupCoords({ lat: coords.lat, lon: coords.lng });
        });
      }
      if (dealData.order?.delivery_address) {
        geocodeWithMapbox(dealData.order.delivery_address).then(coords => {
          if (coords) setDeliveryCoords({ lat: coords.lat, lon: coords.lng });
        });
      }
    };

    fetchDeal();

    // Subscribe to deal status updates via postgres_changes
    const channel = supabase
      .channel(`deal-${dealId}`)
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "deals", filter: `id=eq.${dealId}` },
        (payload) => {
          setDeal(prev => prev ? { ...prev, ...payload.new } : null);
        },
      )
      .subscribe();

    return () => { supabase.removeChannel(channel); };
  }, [dealId]);

  // ── Loading / not-found guards ─────────────────────────────────────────────
  if (loading) {
    return (
      <Card>
        <CardContent className="py-10 text-center">
          <Loader2 className="w-8 h-8 animate-spin mx-auto text-primary" />
        </CardContent>
      </Card>
    );
  }

  if (!deal) {
    return (
      <Card>
        <CardContent className="py-10 text-center text-muted-foreground">
          {t("error.notFound")}
        </CardContent>
      </Card>
    );
  }

  const statusCfg = statusConfig[deal.status as keyof typeof statusConfig] ?? statusConfig.pending;

  // Progress: when in_transit use live distKm if available, else fall back to status preset
  const progress = (() => {
    if (deal.status === "in_transit" && tracking.distKm != null) {
      return Math.min(90, 25 + (1 - Math.min(tracking.distKm, 100) / 100) * 65);
    }
    return statusCfg.progress;
  })();

  const driverStatusInfo = DRIVER_STATUS_LABELS[tracking.status];
  const lang = (language as "ru" | "uz" | "en") in driverStatusInfo
    ? (language as "ru" | "uz" | "en")
    : "ru";

  const timelineSteps: { status: string; labelKey: string; icon: React.ElementType }[] = [
    { status: "pending",    labelKey: "tracking.status.pending",    icon: Package },
    { status: "accepted",   labelKey: "tracking.status.accepted",   icon: CheckCircle },
    { status: "in_transit", labelKey: "tracking.status.in_transit", icon: Truck },
    { status: "delivered",  labelKey: "tracking.status.delivered",  icon: MapPin },
  ];
  const statusOrder = ["pending", "accepted", "in_transit", "delivered"];
  const currentIdx  = statusOrder.indexOf(deal.status);

  return (
    <div className="space-y-4">

      {/* ── Status Card ───────────────────────────────────────────────────── */}
      <Card className="overflow-hidden">
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between">
            <CardTitle className="text-lg flex items-center gap-2">
              <Package className="w-5 h-5" />
              {t("orders.tracking")}
            </CardTitle>
            <Badge className={statusCfg.color}>{t(statusCfg.labelKey)}</Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">

          {/* Progress Bar */}
          <div className="space-y-2">
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">{t("orders.deliveryProgress")}</span>
              <span className="font-medium">{Math.round(progress)}%</span>
            </div>
            <Progress value={Math.round(progress)} className="h-2" />
          </div>

          {/* Status Timeline */}
          <div className="flex justify-between text-xs">
            {timelineSteps.map(({ status: s, labelKey, icon: Icon }, i) => (
              <div key={s} className="flex flex-col items-center">
                <div className={`w-6 h-6 rounded-full flex items-center justify-center ${
                  currentIdx >= i ? "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400" : "bg-muted"
                }`}>
                  <Icon className="w-3 h-3" />
                </div>
                <span className="mt-1 text-muted-foreground">{t(labelKey)}</span>
              </div>
            ))}
          </div>

          {/* Live ETA panel (only when in_transit and we have live data) */}
          {deal.status === "in_transit" && (tracking.distKm != null || tracking.etaMinutes != null) && (
            <div className="grid grid-cols-2 gap-3">
              {tracking.distKm != null && (
                <div className="glass-card p-3 text-center">
                  <div className="flex items-center justify-center gap-1 text-muted-foreground mb-1">
                    <Navigation className="w-4 h-4" />
                    <span className="text-xs">{t("calculator.distance")}</span>
                  </div>
                  <p className="font-bold">{tracking.distKm.toFixed(1)} {t("navigation.km")}</p>
                </div>
              )}
              {tracking.etaMinutes != null && (
                <div className="glass-card p-3 text-center">
                  <div className="flex items-center justify-center gap-1 text-muted-foreground mb-1">
                    <Clock className="w-4 h-4" />
                    <span className="text-xs">ETA</span>
                  </div>
                  <p className="font-bold">
                    ~{tracking.etaMinutes < 60
                      ? `${Math.round(tracking.etaMinutes)} ${t("navigation.minutes")}`
                      : `${Math.floor(tracking.etaMinutes / 60)} ${t("navigation.hours")} ${Math.round(tracking.etaMinutes % 60)} ${t("navigation.minutes")}`}
                  </p>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* ── Driver Info Card ───────────────────────────────────────────────── */}
      {deal.carrier_profile && (
        <Card>
          <CardContent className="p-4">
            <div className="flex items-center gap-4">
              <div className="w-12 h-12 rounded-full bg-driver/10 flex items-center justify-center">
                <Truck className="w-6 h-6 text-driver" />
              </div>
              <div className="flex-1">
                <p className="font-medium">{deal.carrier_profile.full_name || t("role.carrier")}</p>
                <div className="flex items-center gap-2 mt-1 flex-wrap">
                  {/* Online / offline badge */}
                  {deal.status === "in_transit" && (
                    <Badge
                      variant="outline"
                      className={`text-xs gap-1 ${
                        tracking.isOnline
                          ? "border-green-500 text-green-600"
                          : "border-gray-400 text-gray-500"
                      }`}
                    >
                      {tracking.isOnline ? (
                        <><Wifi className="w-3 h-3" /> {t("tracking.driverOnline")}</>
                      ) : (
                        <><WifiOff className="w-3 h-3" />
                          {tracking.lastSeenAgo != null
                            ? ` ${tracking.lastSeenAgo}${t("navigation.meters")} `
                            : ` ${t("tracking.driverOffline")}`}
                        </>
                      )}
                    </Badge>
                  )}
                  {/* Driver status label */}
                  {deal.status === "in_transit" && tracking.status !== "idle" && (
                    <span className={`text-xs font-medium ${driverStatusInfo.color}`}>
                      {driverStatusInfo[lang]}
                    </span>
                  )}
                </div>
              </div>
              <div className="flex gap-2">
                {deal.carrier_profile.phone && (
                  <Button size="icon" variant="outline" asChild>
                    <a href={`tel:${deal.carrier_profile.phone}`}>
                      <Phone className="w-4 h-4" />
                    </a>
                  </Button>
                )}
                <Button size="icon" variant="outline" asChild>
                  <a href={`/deals/${dealId}/chat`}>
                    <MessageSquare className="w-4 h-4" />
                  </a>
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* ── Live Map — receives tracking data directly ─────────────────────── */}
      <LiveMap
        dealId={dealId}
        carrierName={deal.carrier_profile?.full_name || undefined}
        pickupCoords={pickupCoords}
        deliveryCoords={deliveryCoords}
        driverLocation={tracking.location}
        trackHistory={tracking.trackHistory}
        isOnline={tracking.isOnline}
        driverStatus={tracking.status}
      />

      {/* ── Route addresses ────────────────────────────────────────────────── */}
      <Card>
        <CardContent className="p-4 space-y-3">
          <div className="flex items-start gap-3">
            <div className="w-8 h-8 rounded-full bg-green-100 flex items-center justify-center shrink-0">
              <Package className="w-4 h-4 text-green-700" />
            </div>
            <div>
              <p className="text-xs text-muted-foreground">{t("orders.pickup")}</p>
              <p className="text-sm font-medium">{deal.order?.pickup_address}</p>
            </div>
          </div>
          <div className="ml-4 border-l-2 border-dashed border-muted h-6" />
          <div className="flex items-start gap-3">
            <div className="w-8 h-8 rounded-full bg-red-100 flex items-center justify-center shrink-0">
              <MapPin className="w-4 h-4 text-red-700" />
            </div>
            <div>
              <p className="text-xs text-muted-foreground">{t("orders.delivery")}</p>
              <p className="text-sm font-medium">{deal.order?.delivery_address}</p>
            </div>
          </div>
        </CardContent>
      </Card>

    </div>
  );
};
