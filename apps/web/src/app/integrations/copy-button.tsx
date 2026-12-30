"use client";

import { useState } from "react";

import styles from "./integrations.module.css";

interface CopyButtonProps {
  value: string;
  label?: string;
}

export function CopyButton({
  value,
  label = "Copy webhook URL",
}: CopyButtonProps) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setStatus("copied");
    } catch {
      setStatus("failed");
    }
  }

  return (
    <div className={styles.copyControl}>
      <button
        type="button"
        className={styles.secondaryButton}
        onClick={copy}
        aria-label={label}
      >
        {status === "copied" ? "Copied" : "Copy"}
      </button>

      <span role="status" className={styles.copyStatus}>
        {status === "failed"
          ? "Select and copy the value manually."
          : status === "copied"
            ? "Copied to clipboard."
            : ""}
      </span>
    </div>
  );
}
