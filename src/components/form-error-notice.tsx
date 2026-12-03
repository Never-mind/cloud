"use client";

import { useEffect, useRef } from "react";
import { AlertTriangle } from "lucide-react";
import { clsx } from "clsx";
import { notify } from "./app-dialog";

/**
 * 表单错误提示：保留页内提示，同时在错误出现时弹出一条自动消失的通知。
 * 长表单中即使错误区域已经滚出视口，用户也能立即看到失败原因。
 */
export function FormErrorNotice({
  message,
  className,
}: {
  message?: string | null;
  className?: string;
}) {
  const lastNotified = useRef("");
  const text = String(message ?? "").trim();

  useEffect(() => {
    if (!text) {
      lastNotified.current = "";
      return;
    }
    if (lastNotified.current === text) return;
    lastNotified.current = text;
    notify(text, "error");
  }, [text]);

  if (!text) return null;
  return (
    <div
      className={clsx(
        "flex items-start gap-2 rounded border border-danger-border bg-danger-soft px-3 py-2.5 text-sm text-danger",
        className,
      )}
      role="alert"
    >
      <AlertTriangle className="mt-0.5 shrink-0" size={16} />
      <span className="min-w-0 whitespace-pre-line break-words">{text}</span>
    </div>
  );
}
