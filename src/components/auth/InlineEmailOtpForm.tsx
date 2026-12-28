/**
 * InlineEmailOtpForm — OTP-first inline auth UI.
 *
 * PATCH-INLINE-OTP-FIX-BROKEN-FLOW (2026-07-06).
 *
 * Three steps:
 *   email    → user types email, "Продолжить"
 *   details  → ONLY for new users: name/surname/phone + "Получить код"
 *   sent     → 6- or 8-digit OTP + "Подтвердить"
 *
 * `onAuthenticated` is invoked ONLY after `verifyOtp` returns a session.
 * No new tab, no /dashboard redirect.
 */
import { FormEvent, useEffect, useState } from "react";
import { InputOTP, InputOTPGroup, InputOTPSeparator, InputOTPSlot } from "@/components/ui/input-otp";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AlertCircle, Check, Eye, EyeOff, Loader2, Mail, X } from "lucide-react";
import { useInlineEmailOtp } from "@/hooks/useInlineEmailOtp";
import { supabase } from "@/integrations/supabase/client";
import { CONSENT_POLICY_VERSION } from "@/lib/legalVersions";
import {
  REGISTRATION_PASSWORD_MIN_LENGTH,
  checkRegistrationPassword,
} from "@/lib/auth/registrationPassword";

export interface InlineEmailOtpFormProps {
  initialEmail?: string;
  onAuthenticated: (email: string, userId?: string) => void | Promise<void>;
  contextNote?: string;
  emailCtaLabel?: string;
  externalLoading?: boolean;
  /** Require and persist privacy consent for newly created accounts. */
  requirePrivacyConsent?: boolean;
  /** Kept for API compatibility; ignored — details step is decided by identify. */
  collectSignupMeta?: boolean;
}

export function InlineEmailOtpForm({
  initialEmail = "",
  onAuthenticated,
  contextNote,
  emailCtaLabel = "Продолжить",
  externalLoading = false,
  requirePrivacyConsent = false,
}: InlineEmailOtpFormProps) {
  const auth = useInlineEmailOtp();
  const [email, setEmail] = useState(initialEmail);
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [phone, setPhone] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [privacyConsent, setPrivacyConsent] = useState(false);
  const [code, setCode] = useState("");
  const passwordChecks = checkRegistrationPassword(password);
  const passwordValid =
    passwordChecks.minLength && passwordChecks.hasLetter && passwordChecks.hasDigit;
  const passwordsMatch = password.length > 0 && password === confirmPassword;

  useEffect(() => {
    if (initialEmail && !email) setEmail(initialEmail);
  }, [initialEmail, email]);

  const isBusy =
    auth.isSending || auth.isIdentifying || auth.isVerifying || externalLoading;

  const handleSubmitEmail = async (e: FormEvent) => {
    e.preventDefault();
    if (!email.trim()) return;
    await auth.submitEmail(email);
  };

  const handleSubmitDetails = async (e: FormEvent) => {
    e.preventDefault();
    if (
      !firstName.trim()
      || !passwordValid
      || !passwordsMatch
      || (requirePrivacyConsent && !privacyConsent)
    ) return;
    await auth.submitDetails({ firstName, lastName, phone, password });
  };

  const handleVerify = async (e?: FormEvent) => {
    if (e) e.preventDefault();
    if (!/^(?:[0-9]{6}|[0-9]{8})$/.test(code) || isBusy) return;
    const result = await auth.verifyCode(code);
    if (result) {
      if (requirePrivacyConsent && privacyConsent) {
        try {
          await supabase.from("consent_logs").insert({
            user_id: result.userId,
            email: auth.email,
            consent_type: "privacy_policy",
            policy_version: CONSENT_POLICY_VERSION,
            granted: true,
            source: "registration_otp",
          });
          await supabase
            .from("profiles")
            .update({
              consent_version: CONSENT_POLICY_VERSION,
              consent_given_at: new Date().toISOString(),
            })
            .eq("user_id", result.userId);
        } catch (consentError) {
          console.error("[InlineEmailOtpForm] consent logging failed:", consentError);
        }
      }
      // HARD GUARD: onAuthenticated ONLY after verifyOtp success.
      await onAuthenticated(auth.email, result.userId);
    } else {
      setCode("");
    }
  };

  // Explicit submit: six digits may be the prefix of an eight-digit code.
  const handleChangeEmail = () => {
    auth.changeEmail();
    setCode("");
    setFirstName("");
    setLastName("");
    setPhone("");
    setPassword("");
    setConfirmPassword("");
    setShowPassword(false);
    setShowConfirmPassword(false);
    setPrivacyConsent(false);
  };

  return (
    <div className="space-y-3">
      {contextNote && <p className="text-sm text-muted-foreground">{contextNote}</p>}

      {auth.error && (
        <div className="flex items-start gap-2 text-destructive text-sm p-3 rounded-md bg-destructive/10">
          <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
          <span>{auth.error}</span>
        </div>
      )}

      {auth.step === "email" && (
        <form onSubmit={handleSubmitEmail} method="post" action="#" className="space-y-3">
          <div>
            <Label htmlFor="iaf-otp-email">Email</Label>
            <Input
              id="iaf-otp-email"
              name="email"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              autoComplete="email"
              inputMode="email"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
          </div>
          <Button type="submit" size="lg" className="w-full" disabled={isBusy}>
            {isBusy ? (
              <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Проверка…</>
            ) : (
              <><Mail className="mr-2 h-4 w-4" /> {emailCtaLabel}</>
            )}
          </Button>
          <p className="text-xs text-muted-foreground text-center">
            Мы отправим код на email — введите его здесь, ничего открывать не нужно.
          </p>
        </form>
      )}

      {auth.step === "details" && (
        <form onSubmit={handleSubmitDetails} method="post" action="#" className="space-y-3">
          <p className="text-sm text-muted-foreground">
            Заполните данные для <strong>{auth.email}</strong>, чтобы получить код.
          </p>
          <input type="email" name="email" autoComplete="email" value={auth.email} readOnly hidden />
          <div className="grid grid-cols-2 gap-2">
            <div>
              <Label htmlFor="iaf-otp-first">Имя</Label>
              <Input
                id="iaf-otp-first"
                name="given-name"
                autoComplete="given-name"
                required
                value={firstName}
                onChange={(e) => setFirstName(e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="iaf-otp-last">Фамилия</Label>
              <Input
                id="iaf-otp-last"
                name="family-name"
                autoComplete="family-name"
                value={lastName}
                onChange={(e) => setLastName(e.target.value)}
              />
            </div>
          </div>
          <div>
            <Label htmlFor="iaf-otp-phone">Телефон</Label>
            <Input
              id="iaf-otp-phone"
              name="tel"
              type="tel"
              autoComplete="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="iaf-otp-password">Создайте пароль</Label>
            <div className="relative">
              <Input
                id="iaf-otp-password"
                name="new-password"
                type={showPassword ? "text" : "password"}
                required
                minLength={REGISTRATION_PASSWORD_MIN_LENGTH}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="new-password"
                className="pr-11"
              />
              <button
                type="button"
                className="absolute inset-y-0 right-0 flex w-11 items-center justify-center text-muted-foreground hover:text-foreground"
                onClick={() => setShowPassword((value) => !value)}
                aria-label={showPassword ? "Скрыть пароль" : "Показать пароль"}
              >
                {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
            <div className="space-y-1 text-xs" aria-label="Требования к паролю">
              {[
                [passwordChecks.minLength, `Минимум ${REGISTRATION_PASSWORD_MIN_LENGTH} символов`],
                [passwordChecks.hasLetter, "Минимум одна буква"],
                [passwordChecks.hasDigit, "Минимум одна цифра"],
              ].map(([valid, label]) => (
                <div
                  key={String(label)}
                  className={`flex items-center gap-1.5 ${
                    valid ? "text-green-600" : "text-muted-foreground"
                  }`}
                >
                  {valid ? <Check className="h-3 w-3" /> : <X className="h-3 w-3" />}
                  <span>{label}</span>
                </div>
              ))}
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="iaf-otp-confirm-password">Повторите пароль</Label>
            <div className="relative">
              <Input
                id="iaf-otp-confirm-password"
                name="confirm-password"
                type={showConfirmPassword ? "text" : "password"}
                required
                minLength={REGISTRATION_PASSWORD_MIN_LENGTH}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                autoComplete="new-password"
                className="pr-11"
                aria-invalid={confirmPassword.length > 0 && !passwordsMatch}
              />
              <button
                type="button"
                className="absolute inset-y-0 right-0 flex w-11 items-center justify-center text-muted-foreground hover:text-foreground"
                onClick={() => setShowConfirmPassword((value) => !value)}
                aria-label={showConfirmPassword ? "Скрыть повтор пароля" : "Показать повтор пароля"}
              >
                {showConfirmPassword ? (
                  <EyeOff className="h-4 w-4" />
                ) : (
                  <Eye className="h-4 w-4" />
                )}
              </button>
            </div>
            {confirmPassword.length > 0 && (
              <p className={`text-xs ${passwordsMatch ? "text-green-600" : "text-destructive"}`}>
                {passwordsMatch ? "Пароли совпадают" : "Пароли не совпадают"}
              </p>
            )}
          </div>
          {requirePrivacyConsent && (
            <div className="flex items-start gap-3 rounded-xl border border-border/50 bg-muted/50 p-3">
              <Checkbox
                id="iaf-otp-privacy-consent"
                checked={privacyConsent}
                onCheckedChange={(checked) => setPrivacyConsent(checked === true)}
                className="mt-0.5"
              />
              <Label
                htmlFor="iaf-otp-privacy-consent"
                className="cursor-pointer text-xs leading-relaxed"
              >
                Я согласен(на) с{" "}
                <a
                  href="/privacy"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-primary hover:underline"
                >
                  Политикой конфиденциальности
                </a>{" "}
                и даю{" "}
                <a
                  href="/consent"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-primary hover:underline"
                >
                  согласие
                </a>{" "}
                на обработку персональных данных.
              </Label>
            </div>
          )}
          <Button
            type="submit"
            size="lg"
            className="w-full"
            disabled={
              isBusy
              || !firstName.trim()
              || !passwordValid
              || !passwordsMatch
              || (requirePrivacyConsent && !privacyConsent)
            }
          >
            {isBusy ? (
              <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Отправка…</>
            ) : (
              <><Mail className="mr-2 h-4 w-4" /> Получить код</>
            )}
          </Button>
          <button
            type="button"
            className="text-xs text-muted-foreground underline w-full text-center"
            onClick={handleChangeEmail}
            disabled={isBusy}
          >
            Другой email
          </button>
        </form>
      )}

      {auth.step === "sent" && (
        <form onSubmit={handleVerify} method="post" action="#" className="space-y-3">
          <p className="text-sm text-muted-foreground">
            Код отправлен на <strong>{auth.email}</strong>. Введите код из письма (6 или 8 цифр) и нажмите «Подтвердить».
          </p>
          <p className="text-xs text-muted-foreground">
            Если письма нет во «Входящих» — проверьте папку «Спам»/«Промоакции».
          </p>

          <div className="flex justify-center">
            <InputOTP
              maxLength={8}
              value={code}
              onChange={setCode}
              autoFocus
              disabled={isBusy}
              autoComplete="one-time-code"
              inputMode="numeric"
              pattern="[0-9]*"
              name="one-time-code"
              id="one-time-code"
            >
              <InputOTPGroup>
                <InputOTPSlot index={0} className="w-8 sm:w-10" />
                <InputOTPSlot index={1} className="w-8 sm:w-10" />
                <InputOTPSlot index={2} className="w-8 sm:w-10" />
                <InputOTPSlot index={3} className="w-8 sm:w-10" />
              </InputOTPGroup>
              <InputOTPSeparator />
              <InputOTPGroup>
                <InputOTPSlot index={4} className="w-8 sm:w-10" />
                <InputOTPSlot index={5} className="w-8 sm:w-10" />
                <InputOTPSlot index={6} className="w-8 sm:w-10" />
                <InputOTPSlot index={7} className="w-8 sm:w-10" />
              </InputOTPGroup>
            </InputOTP>
          </div>

          <Button type="submit" size="lg" className="w-full" disabled={isBusy || !/^(?:[0-9]{6}|[0-9]{8})$/.test(code)}>
            {auth.isVerifying || externalLoading ? (
              <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Проверка…</>
            ) : (
              "Подтвердить"
            )}
          </Button>

          <div className="flex items-center justify-between text-xs">
            <button
              type="button"
              className="text-primary hover:underline disabled:text-muted-foreground disabled:no-underline"
              onClick={auth.resend}
              disabled={auth.resendIn > 0 || isBusy}
            >
              {auth.resendIn > 0 ? `Отправить снова через ${auth.resendIn}с` : "Отправить код ещё раз"}
            </button>
            <button
              type="button"
              className="text-muted-foreground underline"
              onClick={handleChangeEmail}
              disabled={isBusy}
            >
              Другой email
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
