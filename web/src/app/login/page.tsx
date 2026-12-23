"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { motion, useReducedMotion } from "motion/react";
import { toast } from "sonner";

import { Button as ArcButton } from "@/components/arc/button/button";
import { PasswordField } from "@/components/arc/password-field/password-field";
import { HeaderActions } from "@/components/header-actions";
import { PageLoader } from "@/components/page-loader";
import { BrandMark } from "@/components/shell/brand";
import { login } from "@/lib/api";
import { pageFadeUp } from "@/lib/motion";
import { useRedirectIfAuthenticated } from "@/lib/use-auth-guard";
import { getDefaultRouteForRole, setStoredAuthSession } from "@/store/auth";

export default function LoginPage() {
  const router = useRouter();
  const reduceMotion = useReducedMotion();
  const [authKey, setAuthKey] = useState("");
  const [error, setError] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const { isCheckingAuth } = useRedirectIfAuthenticated();

  const handleLogin = async () => {
    const normalizedAuthKey = authKey.trim();
    if (!normalizedAuthKey) {
      setError("请输入密钥");
      return;
    }

    setIsSubmitting(true);
    try {
      const data = await login(normalizedAuthKey);
      await setStoredAuthSession({
        key: normalizedAuthKey,
        role: data.role,
        subjectId: data.subject_id,
        name: data.name,
      });
      router.replace(getDefaultRouteForRole(data.role));
    } catch (error) {
      const message = error instanceof Error ? error.message : "登录失败";
      setError(message);
      toast.error(message);
    } finally {
      setIsSubmitting(false);
    }
  };

  if (isCheckingAuth) {
    return <PageLoader className="h-full" />;
  }

  return (
    <div className="relative grid h-full min-h-0 w-full place-items-center overflow-y-auto px-4 py-10">
      <HeaderActions className="fixed top-4 right-4 z-10" />
      <motion.div
        className="w-full max-w-[400px] space-y-6"
        initial={reduceMotion ? false : "hidden"}
        animate="show"
        variants={reduceMotion ? undefined : pageFadeUp}
      >
        <BrandMark className="px-1" />

        <div className="surface-raised space-y-6 rounded-[24px] p-6 sm:p-7">
          <div className="space-y-2">
            <h1 className="text-[24px] leading-tight font-medium tracking-tight text-foreground">登录控制台</h1>
            <p className="text-sm leading-6 text-muted-foreground">输入密钥后继续使用号池管理和图片生成功能。</p>
          </div>

          <form
            className="space-y-5"
            onSubmit={(event) => {
              event.preventDefault();
              void handleLogin();
            }}
          >
            <div className="space-y-1.5">
              <PasswordField
                id="auth-key"
                label="访问密钥"
                autoComplete="current-password"
                placeholder="请输入管理员或用户密钥"
                value={authKey}
                onChange={(event) => {
                  setAuthKey(event.target.value);
                  if (error) setError("");
                }}
                messages={{ showPassword: "显示密钥", hidePassword: "隐藏密钥" }}
              />
              <div className="min-h-5 text-xs text-destructive" role={error ? "alert" : undefined}>
                {error}
              </div>
            </div>

            <ArcButton type="submit" size="lg" className="w-full" loading={isSubmitting}>
              {isSubmitting ? "正在验证…" : "登录"}
            </ArcButton>
          </form>
        </div>

        <p className="px-1 text-center text-xs leading-5 text-muted-foreground">
          管理员密钥可进入全部功能；普通用户密钥只能使用画图。
        </p>
      </motion.div>
    </div>
  );
}
