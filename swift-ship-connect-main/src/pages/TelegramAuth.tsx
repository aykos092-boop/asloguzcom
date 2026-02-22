import { useState, useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/integrations/supabase/client";
import { useFirebaseAuth } from "@/contexts/FirebaseAuthContext";
import { useLanguage } from "@/contexts/LanguageContext";
import { PhoneCountryPicker, COUNTRY_CODES, applyMask } from "@/components/auth/PhoneCountryPicker";
import { BRAND } from "@/config/brand";
import { ArrowLeft, Loader2, Phone, MessageCircle, User, Truck, CheckCircle, AlertTriangle } from "lucide-react";
import {
  sendOTP as sendOTPDirect,
  verifyOTP as verifyOTPDirect,
  registerTelegramUser,
} from "@/services/telegramService";

type Step = 'phone' | 'otp' | 'register';
type Role = 'client' | 'carrier';

const MAX_ATTEMPTS = 3;
const OTP_TIMER_SECONDS = 180; // 3 minutes
const RESEND_COOLDOWN = 60;

const TelegramAuth = () => {
  const navigate = useNavigate();
  const { toast } = useToast();
  const { user, loginWithTelegram } = useFirebaseAuth();
  const { t } = useLanguage();
  
  const [step, setStep] = useState<Step>('phone');
  const [phone, setPhone] = useState('');
  const [otp, setOtp] = useState('');
  const [fullName, setFullName] = useState('');
  const [role, setRole] = useState<Role>('client');
  const [loading, setLoading] = useState(false);
  const [countdown, setCountdown] = useState(0);
  const [resendCooldown, setResendCooldown] = useState(0);
  const [verifiedPhone, setVerifiedPhone] = useState('');
  const [attempts, setAttempts] = useState(0);
  const [blocked, setBlocked] = useState(false);
  const [selectedCountry, setSelectedCountry] = useState(COUNTRY_CODES[0]); // Default to Uzbekistan

  // Redirect if already authenticated
  useEffect(() => {
    if (user) navigate('/dashboard');
  }, [user, navigate]);

  // OTP countdown timer
  useEffect(() => {
    if (countdown > 0) {
      const timer = setTimeout(() => setCountdown(c => c - 1), 1000);
      return () => clearTimeout(timer);
    }
  }, [countdown]);

  // Resend cooldown timer
  useEffect(() => {
    if (resendCooldown > 0) {
      const timer = setTimeout(() => setResendCooldown(c => c - 1), 1000);
      return () => clearTimeout(timer);
    }
  }, [resendCooldown]);

  const formatPhone = (value: string) => {
    const digits = value.replace(/\D/g, '');
    return applyMask(digits, selectedCountry.mask);
  };

  const handlePhoneChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setPhone(formatPhone(e.target.value));
  };

  const sendOTP = async () => {
    const digits = phone.replace(/\D/g, '');
    if (digits.length < selectedCountry.maxDigits) {
      toast({ 
        title: t("auth.errorTitle"), 
        description: t("auth.invalidPhone"), 
        variant: "destructive" 
      });
      return;
    }

    setLoading(true);
    try {
      // Try Edge Function first, fallback to direct client implementation
      let result: { success: boolean; error?: string; retryAfter?: number } | null = null;
      try {
        const { data, error } = await supabase.functions.invoke('telegram-login', {
          body: { action: 'send', phone: selectedCountry.dialCode + digits }
        });
        if (!error) result = data;
      } catch {
        // EF not deployed — use direct client implementation
      }

      if (!result) {
        result = await sendOTPDirect(selectedCountry.dialCode + digits);
      }

      if (result?.success) {
        setStep('otp');
        setCountdown(OTP_TIMER_SECONDS);
        setResendCooldown(RESEND_COOLDOWN);
        setAttempts(0);
        setBlocked(false);
        setOtp('');
        toast({ 
          title: t("auth.codeSentTitle"), 
          description: t("auth.checkTelegram") 
        });
      } else {
        throw new Error(result?.error || t("auth.sendError"));
      }
    } catch (error: any) {
      toast({ 
        title: t("auth.errorTitle"), 
        description: error.message || t("auth.failedToSend"), 
        variant: "destructive" 
      });
    } finally {
      setLoading(false);
    }
  };

  const verifyOTP = async () => {
    if (otp.length < 4) {
      toast({ 
        title: t("auth.errorTitle"), 
        description: t("auth.invalidCodeFull"), 
        variant: "destructive" 
      });
      return;
    }

    if (blocked) {
      toast({ 
        title: t("auth.blocked"), 
        description: t("auth.tooManyAttempts"), 
        variant: "destructive" 
      });
      return;
    }

    const digits = phone.replace(/\D/g, '');
    setLoading(true);
    try {
      // Try Edge Function first, fallback to direct client
      let data: any = null;
      try {
        const { data: efData, error: efError } = await supabase.functions.invoke('telegram-login', {
          body: { action: 'verify', phone: selectedCountry.dialCode + digits, code: otp }
        });
        if (!efError) data = efData;
      } catch {
        // EF not deployed
      }

      if (!data) {
        data = await verifyOTPDirect(selectedCountry.dialCode + digits, otp);
      }

      if (!data.success) {
        if (data.blocked) {
          setBlocked(true);
          setAttempts(MAX_ATTEMPTS);
        } else if (data.attemptsRemaining !== undefined) {
          setAttempts(MAX_ATTEMPTS - data.attemptsRemaining);
        }
        throw new Error(data.error || t("auth.invalidCode"));
      }

      if (data.action === 'login') {
        loginWithTelegram({ user: data.user, sessionToken: data.sessionToken });
        toast({ 
          title: t("auth.welcomeBack"), 
          description: `${t("auth.loggedInAs")} ${data.user.fullName}` 
        });
        navigate('/dashboard');
      } else if (data.action === 'needs_registration') {
        setVerifiedPhone(selectedCountry.dialCode + digits);
        setStep('register');
        toast({ 
          title: t("auth.phoneConfirmed"), 
          description: t("auth.fillRegistrationData") 
        });
      }
    } catch (error: any) {
      toast({ 
        title: t("auth.errorTitle"), 
        description: error.message || t("auth.invalidCode"), 
        variant: "destructive" 
      });
      setOtp('');
    } finally {
      setLoading(false);
    }
  };

  const register = async () => {
    if (!fullName.trim() || fullName.trim().length < 2) {
      toast({ 
        title: t("auth.errorTitle"), 
        description: t("auth.invalidName"), 
        variant: "destructive" 
      });
      return;
    }

    setLoading(true);
    try {
      // Try Edge Function first, fallback to direct client
      let data: any = null;
      try {
        const { data: efData, error: efError } = await supabase.functions.invoke('telegram-login', {
          body: { action: 'register', phone: verifiedPhone, fullName: fullName.trim(), role }
        });
        if (!efError) data = efData;
      } catch {
        // EF not deployed
      }

      if (!data) {
        data = await registerTelegramUser(verifiedPhone, fullName.trim(), role);
      }

      if (data.success && data.user && data.sessionToken) {
        loginWithTelegram({ user: data.user, sessionToken: data.sessionToken });
        toast({ 
          title: t("auth.registrationComplete"), 
          description: `${t("auth.welcomeToBrand")} ${BRAND.name}` 
        });
        navigate('/dashboard');
      } else {
        throw new Error(data.error || t("auth.registrationError"));
      }
    } catch (error: any) {
      toast({ 
        title: t("auth.errorTitle"), 
        description: error.message || t("auth.registrationError"), 
        variant: "destructive" 
      });
    } finally {
      setLoading(false);
    }
  };

  const formatTime = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, '0')}`;

  return (
    <div className="min-h-screen bg-gradient-to-br from-background via-muted/20 to-background flex items-center justify-center p-4">
      <div className="absolute inset-0 overflow-hidden pointer-events-none">
        <div className="absolute top-1/4 -left-32 w-96 h-96 bg-primary/10 rounded-full blur-3xl" />
        <div className="absolute bottom-1/4 -right-32 w-96 h-96 bg-accent/10 rounded-full blur-3xl" />
      </div>

      <div className="relative w-full max-w-md">
        <Button variant="ghost" className="mb-4" onClick={() => step === 'phone' ? navigate("/") : setStep('phone')}>
          <ArrowLeft className="w-4 h-4 mr-2" />
          {step === 'phone' ? t("auth.backToHome") : t("auth.back")}
        </Button>

        <Card className="border-2">
          <CardHeader className="text-center">
            <div className="mx-auto w-16 h-16 rounded-full bg-primary/10 flex items-center justify-center mb-2">
              <MessageCircle className="w-8 h-8 text-primary" />
            </div>
            <CardTitle className="text-2xl font-bold">
              {step === 'register' ? t("auth.registration") : t("auth.loginViaTelegram")}
            </CardTitle>
            <CardDescription>
              {step === 'phone' && <><>{t("auth.codeFromBotName")}</> <span className="font-semibold text-primary">@asloguz</span></>}
              {step === 'otp' && t("auth.enterCodeFromTelegram")}
              {step === 'register' && t("auth.fillDataForAccount")}
            </CardDescription>
          </CardHeader>

          <CardContent className="space-y-4">
            {/* ─── STEP 1: PHONE ────────────────────────────────────── */}
            {step === 'phone' && (
              <>
                <div className="space-y-2">
                  <Label htmlFor="phone" className="flex items-center gap-2">
                    <Phone className="w-4 h-4" />
                    {t("auth.phoneNumber")}
                  </Label>
                  <div className="flex">
                    <PhoneCountryPicker
                      selected={selectedCountry}
                      onChange={setSelectedCountry}
                    />
                    <Input
                      id="phone"
                      type="tel"
                      placeholder={selectedCountry.mask.replace(/X/g, '0')}
                      value={phone}
                      onChange={handlePhoneChange}
                      className="text-lg rounded-l-none border-l-0"
                      maxLength={selectedCountry.mask.length}
                    />
                  </div>
                </div>

                <div className="flex items-center gap-2 p-3 rounded-lg bg-muted text-muted-foreground">
                  <MessageCircle className="w-4 h-4 flex-shrink-0" />
                  <span className="text-sm">{t("auth.codeSentViaBot")}</span>
                </div>

                <Button onClick={sendOTP} disabled={loading || phone.replace(/\D/g, '').length < selectedCountry.maxDigits} className="w-full" size="lg">
                  {loading ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" />{t("auth.sending")}</> : t("auth.getCode")}
                </Button>

                <div className="relative">
                  <div className="absolute inset-0 flex items-center"><div className="w-full border-t" /></div>
                  <div className="relative flex justify-center text-xs uppercase">
                    <span className="bg-background px-2 text-muted-foreground">{t("common.or")}</span>
                  </div>
                </div>

                <Button variant="outline" className="w-full" onClick={() => navigate("/auth")}>
                  {t("auth.signInWithEmail")}
                </Button>
              </>
            )}

            {/* ─── STEP 2: OTP ──────────────────────────────────────── */}
            {step === 'otp' && (
              <>
                <div className="text-center space-y-2">
                  <p className="text-sm text-muted-foreground">
                    {t("auth.codeSentTo")} <span className="font-medium text-foreground">{selectedCountry.dialCode} {phone}</span>
                  </p>
                  {countdown > 0 && (
                    <p className="text-sm font-medium text-primary">
                      {t("auth.codeValid")} {formatTime(countdown)}
                    </p>
                  )}
                  {countdown === 0 && (
                    <p className="text-sm font-medium text-destructive">
                      {t("auth.codeExpired")}
                    </p>
                  )}
                </div>

                {/* Attempt counter */}
                {attempts > 0 && !blocked && (
                  <div className="flex items-center gap-2 p-2 rounded-lg bg-destructive/10 text-destructive text-sm">
                    <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                    <span>{t("auth.attemptsOf")} {attempts} {t("auth.of")} {MAX_ATTEMPTS}</span>
                  </div>
                )}

                {blocked && (
                  <div className="flex items-center gap-2 p-3 rounded-lg bg-destructive/10 text-destructive text-sm">
                    <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                    <span>{t("auth.attemptsExhaustedFull")}</span>
                  </div>
                )}

                <div className="flex justify-center">
                  <InputOTP maxLength={6} value={otp} onChange={setOtp}>
                    <InputOTPGroup>
                      <InputOTPSlot index={0} />
                      <InputOTPSlot index={1} />
                      <InputOTPSlot index={2} />
                      <InputOTPSlot index={3} />
                      <InputOTPSlot index={4} />
                    </InputOTPGroup>
                  </InputOTP>
                </div>

                <div className="flex gap-2">
                  <Button variant="outline" onClick={() => { setStep('phone'); setOtp(''); setAttempts(0); setBlocked(false); }} className="flex-1">
                    {t("auth.changeNumber")}
                  </Button>
                  <Button
                    onClick={verifyOTP}
                    disabled={loading || otp.length < 4 || blocked || countdown === 0}
                    className="flex-1"
                  >
                    {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : (
                      <><CheckCircle className="w-4 h-4 mr-2" />{t("auth.confirm")}</>
                    )}
                  </Button>
                </div>

                {(countdown === 0 || blocked) && resendCooldown === 0 && (
                  <Button variant="ghost" onClick={sendOTP} disabled={loading} className="w-full">
                    {t("auth.resendCode")}
                  </Button>
                )}

                {resendCooldown > 0 && (
                  <p className="text-center text-xs text-muted-foreground">
                    {t("auth.resendCooldown")} {resendCooldown} {t("auth.seconds")}.
                  </p>
                )}
              </>
            )}

            {/* ─── STEP 3: REGISTRATION ────────────────────────────── */}
            {step === 'register' && (
              <>
                <div className="flex items-center gap-2 p-3 rounded-lg bg-primary/5 text-foreground border border-primary/20">
                  <CheckCircle className="w-4 h-4 flex-shrink-0 text-primary" />
                  <span className="text-sm">{t("auth.phoneVerifiedWithCode")} {verifiedPhone} {t("auth.verified")}</span>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="fullName" className="flex items-center gap-2">
                    <User className="w-4 h-4" />
                    {t("auth.fullName")}
                  </Label>
                  <Input
                    id="fullName"
                    placeholder="Иван Иванов"
                    value={fullName}
                    onChange={e => setFullName(e.target.value)}
                    maxLength={100}
                  />
                </div>

                <div className="space-y-3">
                  <Label className="text-base font-medium">{t("auth.selectRole")}</Label>
                  <RadioGroup value={role} onValueChange={v => setRole(v as Role)} className="grid grid-cols-2 gap-4">
                    <Label htmlFor="tg-role-client" className={`flex flex-col items-center gap-2 p-4 rounded-xl border-2 cursor-pointer transition-all ${role === "client" ? "border-primary bg-primary/5" : "border-border hover:border-primary/50"}`}>
                      <RadioGroupItem value="client" id="tg-role-client" className="sr-only" />
                      <div className="w-12 h-12 rounded-full bg-primary/10 flex items-center justify-center">
                        <User className="w-6 h-6 text-primary" />
                      </div>
                      <span className="font-medium">{t("auth.clientRole")}</span>
                      <span className="text-xs text-muted-foreground text-center">{t("auth.clientDesc")}</span>
                    </Label>
                    <Label htmlFor="tg-role-carrier" className={`flex flex-col items-center gap-2 p-4 rounded-xl border-2 cursor-pointer transition-all ${role === "carrier" ? "border-primary bg-primary/5" : "border-border hover:border-primary/50"}`}>
                      <RadioGroupItem value="carrier" id="tg-role-carrier" className="sr-only" />
                      <div className="w-12 h-12 rounded-full bg-primary/10 flex items-center justify-center">
                        <Truck className="w-6 h-6 text-primary" />
                      </div>
                      <span className="font-medium">{t("auth.carrierRole")}</span>
                      <span className="text-xs text-muted-foreground text-center">{t("auth.carrierDesc")}</span>
                    </Label>
                  </RadioGroup>
                </div>

                <Button onClick={register} disabled={loading || !fullName.trim() || fullName.trim().length < 2} className="w-full" size="lg">
                  {loading ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" />{t("auth.registering")}</> : t("auth.register")}
                </Button>
              </>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
};

export default TelegramAuth;
