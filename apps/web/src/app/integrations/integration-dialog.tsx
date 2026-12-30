"use client";

import { useId, useRef, useState, useTransition, type FormEvent } from "react";

import { useRouter } from "next/navigation";

import {
  createIntegration,
  disableIntegration,
  rotateIntegrationCredential,
} from "./actions";

import { CopyButton } from "./copy-button";

import styles from "./integrations.module.css";

type DialogProps =
  | {
      mode: "create";
    }
  | {
      mode: "rotate" | "disable";
      integrationId: string;
      integrationName: string;
    };

type IssuedSecret = {
  signingSecret: string;
  webhookUrl: string | null;
};

const labels = {
  create: {
    trigger: "Create integration",
    title: "Create integration",
    submit: "Create integration",
    pending: "Creating…",
  },
  rotate: {
    trigger: "Rotate secret",
    title: "Rotate signing secret",
    submit: "Rotate secret",
    pending: "Rotating…",
  },
  disable: {
    trigger: "Disable",
    title: "Disable integration",
    submit: "Disable integration",
    pending: "Disabling…",
  },
};

export function IntegrationDialog(props: DialogProps) {
  const router = useRouter();

  const dialogRef = useRef<HTMLDialogElement>(null);
  const completedRef = useRef<HTMLHeadingElement>(null);
  const submittingRef = useRef(false);

  const titleId = useId();
  const nameId = useId();

  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [issued, setIssued] = useState<IssuedSecret | null>(null);

  const [disabled, setDisabled] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);

  const [isPending, startTransition] = useTransition();

  const current = labels[props.mode];

  function openDialog() {
    setName("");
    setError(null);
    setIssued(null);
    setDisabled(false);
    setAcknowledged(false);

    dialogRef.current?.showModal();
  }

  function closeDialog() {
    if (submittingRef.current || isPending) {
      return;
    }

    if (issued && !acknowledged) {
      return;
    }

    dialogRef.current?.close();
  }

  function handleClose() {
    const completed = Boolean(issued) || disabled;

    setIssued(null);
    setDisabled(false);
    setAcknowledged(false);
    setError(null);
    setName("");

    if (completed) {
      if (props.mode === "create" && window.location.search) {
        router.replace("/integrations");
      } else {
        router.refresh();
      }
    }
  }

  function focusCompletion() {
    requestAnimationFrame(() => {
      completedRef.current?.focus();
    });
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (submittingRef.current || isPending) {
      return;
    }

    if (props.mode === "create" && !name.trim()) {
      setError("Enter an integration name.");
      return;
    }

    submittingRef.current = true;
    setError(null);

    startTransition(async () => {
      try {
        if (props.mode === "disable") {
          const result = await disableIntegration(props.integrationId);

          if (!result.ok) {
            setError(result.message);
            return;
          }

          setDisabled(true);
          focusCompletion();

          return;
        }

        const result =
          props.mode === "create"
            ? await createIntegration(name.trim())
            : await rotateIntegrationCredential(props.integrationId);

        if (!result.ok) {
          setError(result.message);
          return;
        }

        setIssued(result.data);
        focusCompletion();
      } catch {
        setError(
          "Couldn't confirm the result. Refresh the page before trying again.",
        );
      } finally {
        submittingRef.current = false;
      }
    });
  }

  return (
    <>
      <button
        type="button"
        onClick={openDialog}
        className={
          props.mode === "create"
            ? styles.primaryButton
            : props.mode === "disable"
              ? styles.dangerOutline
              : styles.secondaryButton
        }
        aria-haspopup="dialog"
      >
        {current.trigger}
      </button>

      <dialog
        ref={dialogRef}
        className={styles.dialog}
        aria-labelledby={titleId}
        onClose={handleClose}
        onCancel={(event) => {
          if (isPending || submittingRef.current || (issued && !acknowledged)) {
            event.preventDefault();
          }
        }}
      >
        {issued ? (
          <div className={styles.dialogContent}>
            <div>
              <p className={styles.successLabel}>SUCCESS</p>

              <h2 id={titleId} ref={completedRef} tabIndex={-1}>
                {props.mode === "create"
                  ? "Integration created"
                  : "Signing secret rotated"}
              </h2>
            </div>

            <div className={styles.warning}>
              <strong>Save your signing secret now.</strong>

              <p>
                You will not be able to view it again. Store it securely in your
                external application&apos;s secret manager.
              </p>
            </div>

            {props.mode === "rotate" && (
              <p className={styles.muted}>
                The previous signing secret is no longer valid. Update your
                external application before sending additional events.
              </p>
            )}

            {issued.webhookUrl ? (
              <div>
                <p className={styles.label}>Webhook URL</p>

                <div className={styles.copyRow}>
                  <code className={styles.code}>{issued.webhookUrl}</code>

                  <CopyButton
                    value={issued.webhookUrl}
                    label="Copy webhook URL"
                  />
                </div>
              </div>
            ) : (
              <p className={styles.muted}>
                The public webhook URL has not been configured.
              </p>
            )}

            <div>
              <p className={styles.label}>Signing secret</p>

              <div className={styles.copyRow}>
                <code className={styles.secret}>{issued.signingSecret}</code>

                <CopyButton
                  value={issued.signingSecret}
                  label="Copy signing secret"
                />
              </div>
            </div>

            <label className={styles.acknowledgement}>
              <input
                type="checkbox"
                checked={acknowledged}
                onChange={(event) => setAcknowledged(event.target.checked)}
              />

              <span>I have saved the signing secret securely.</span>
            </label>

            <div className={styles.dialogActions}>
              <button
                type="button"
                disabled={!acknowledged || isPending}
                onClick={closeDialog}
              >
                Done
              </button>
            </div>
          </div>
        ) : disabled ? (
          <div className={styles.dialogContent}>
            <div>
              <p className={styles.successLabel}>SUCCESS</p>

              <h2 id={titleId} ref={completedRef} tabIndex={-1}>
                Integration disabled
              </h2>
            </div>

            <p>
              New webhook deliveries will be rejected. Previously accepted
              feedback and delivery history remain available.
            </p>

            <div className={styles.dialogActions}>
              <button type="button" onClick={closeDialog}>
                Done
              </button>
            </div>
          </div>
        ) : (
          <form
            className={styles.dialogContent}
            onSubmit={handleSubmit}
            aria-busy={isPending}
          >
            <h2 id={titleId}>{current.title}</h2>

            {props.mode === "create" && (
              <>
                <p className={styles.muted}>
                  Connect an external application to receive signed feedback
                  events.
                </p>

                <div className={styles.field}>
                  <label htmlFor={nameId}>Integration name</label>

                  <input
                    id={nameId}
                    name="integrationName"
                    type="text"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    placeholder="Customer support platform"
                    maxLength={120}
                    required
                    disabled={isPending}
                    autoComplete="off"
                  />

                  <span className={styles.muted}>
                    Choose a recognizable name for the external application.
                  </span>
                </div>
              </>
            )}

            {props.mode === "rotate" && (
              <>
                <p>
                  Rotate the signing secret for{" "}
                  <strong>{props.integrationName}</strong>?
                </p>

                <div className={styles.warning}>
                  <strong>
                    The current secret will stop working immediately.
                  </strong>

                  <p>
                    Existing feedback and delivery history will be preserved.
                    You will need to configure the new secret in the external
                    application.
                  </p>
                </div>
              </>
            )}

            {props.mode === "disable" && (
              <>
                <p>
                  Disable <strong>{props.integrationName}</strong>?
                </p>

                <div className={styles.dangerNotice}>
                  <strong>
                    This integration will stop receiving feedback.
                  </strong>

                  <p>
                    Its signing credential will be revoked. Previous deliveries
                    will remain available. You cannot reactivate this
                    integration.
                  </p>
                </div>
              </>
            )}

            {error && (
              <p className={styles.error} role="alert">
                {error}
              </p>
            )}

            <div className={styles.dialogActions}>
              <button
                type="button"
                className={styles.secondaryButton}
                onClick={closeDialog}
                disabled={isPending}
              >
                Cancel
              </button>

              <button
                type="submit"
                disabled={isPending}
                className={
                  props.mode === "disable"
                    ? styles.dangerButton
                    : styles.primaryButton
                }
              >
                {isPending ? current.pending : current.submit}
              </button>
            </div>
          </form>
        )}
      </dialog>
    </>
  );
}
