"use client";

import { useRef, useState, type Ref } from "react";
import { KeyRound, RotateCw } from "lucide-react";
import { PendingIcon } from "@/components/ui/pending-icon";
import { useEditorSubmission } from "@/hooks/use-editor-submission";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@/server/trpc/router";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { actionSurfaceIsVisible } from "@/lib/action-surface";
import { accountKeyBundleSchema } from "@/lib/kbs-account-key";
import { DialogField, SettingsSection, SettingsRow, SettingsTable } from "@/components/ui/settings";
import { TableCell, TableRow } from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FieldError } from "@/components/ui/field-error";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
} from "@/components/ui/alert-dialog";

type KbsStatus = inferRouterOutputs<AppRouter>["account"]["kbsStatus"];
type RotateInput = inferRouterInputs<AppRouter>["account"]["rotateKbsKey"];
interface RotationDraft {
  kid: string;
  publicKey: string;
  signature: string;
}
const EMPTY_ROTATION: RotationDraft = { kid: "", publicKey: "", signature: "" };
const rotationBundleSchema = accountKeyBundleSchema.omit({ accountId: true });

export function kbsSettingsErrorMessage(message: string): string {
  if (message === "kbs_rotation_failed")
    return "The authority could not rotate the key. Retry the rotation.";
  if (message === "kbs_retirement_pending")
    return "Authority retirement is pending. Retry to finish retiring the old generation.";
  if (message.startsWith("key_not_converged:"))
    return "Retirement is blocked. Wait for secrets, pending pushes and runtime stores to converge.";
  if (message === "kbs_key_pending")
    return "The account key is not registered yet. Retry provisioning or register a signed bundle.";
  return message;
}

function KeyDate({ value }: { value: Date | null }) {
  if (!value) return <span className="text-t3">—</span>;
  const iso = value.toISOString();
  return (
    <time dateTime={iso} title={iso}>
      {iso.slice(0, 16).replace("T", " ")} UTC
    </time>
  );
}

export function KbsKeyGenerations({
  status,
  canManage,
  pending,
  onRotate,
  onRetire,
  onConfirm,
  retirementError,
  progressRef,
}: {
  status: KbsStatus;
  canManage: boolean;
  pending: boolean;
  onRotate: (expectedKid: string) => void;
  onRetire: (kid: string) => void;
  onConfirm: (kid: string) => void;
  retirementError?: { kid: string; message: string } | null;
  progressRef?: Ref<HTMLDivElement>;
}) {
  const active = status.generations.find((key) => key.status === "active");
  const rotation = status.rotation;
  return (
    <>
      <SettingsSection
        title="Key generations"
        description="New secrets use the active key. Retire an old key only after all ciphertext has converged."
      >
        <SettingsTable
          columns={[
            { key: "kid", label: "Key ID (kid)" },
            { key: "status", label: "Status" },
            { key: "createdAt", label: "Created" },
            { key: "retireRequestedAt", label: "Retirement requested" },
            { key: "retiredAt", label: "Retired" },
          ]}
          data-testid="kbs-generations"
        >
          {status.generations.map((key) => (
            <TableRow key={key.kid}>
              <TableCell className="font-mono text-12">{key.kid}</TableCell>
              <TableCell>
                <span className={key.status === "active" ? "chip active" : "chip inactive"}>
                  {key.status}
                </span>
              </TableCell>
              <TableCell className="text-12">
                <KeyDate value={key.createdAt} />
              </TableCell>
              <TableCell className="text-12">
                <KeyDate value={key.retireRequestedAt} />
              </TableCell>
              <TableCell className="text-12">
                <KeyDate value={key.retiredAt} />
              </TableCell>
            </TableRow>
          ))}
        </SettingsTable>
        {canManage && active ? (
          <Button
            variant="ghost"
            data-testid="kbs-rotate"
            disabled={pending || !!rotation}
            onClick={() => {
              onRotate(active.kid);
            }}
          >
            Rotate key
          </Button>
        ) : null}
        {rotation ? (
          <div
            ref={progressRef}
            className="flex flex-col gap-3"
            data-testid="kbs-rotation-progress"
          >
            <p className="text-13 text-t2">
              Old generation: <span className="font-mono break-all">{rotation.retiringKid}</span>
            </p>
            <p role="status" className="text-13 text-t1">
              {rotation.phase === "resealing"
                ? "Re-sealing secrets"
                : rotation.phase === "ready"
                  ? "Ready to retire"
                  : "Awaiting authority retirement"}
            </p>
            <SettingsRow label="Secrets on old key">
              <span className="text-13 tabular-nums">{rotation.oldSecrets}</span>
            </SettingsRow>
            <SettingsRow label="Pending pushes on old key">
              <span className="text-13 tabular-nums">{rotation.pendingPushes}</span>
            </SettingsRow>
            {rotation.resealError ? (
              <p role="alert" className="text-13 text-destructive">
                {rotation.resealError}
              </p>
            ) : null}
            <p className="text-13 text-t3">
              Restart encrypted runtimes so their store keys can be re-wrapped.
            </p>
            {rotation.phase === "awaiting_authority" ? (
              status.hosted ? (
                <>
                  <p className="text-13 text-t2">Authority retirement pending — retry to finish.</p>
                  {canManage ? (
                    <Button
                      variant="ghost"
                      className="self-start"
                      disabled={pending}
                      data-testid="kbs-retire-retry"
                      onClick={() => {
                        onRetire(rotation.retiringKid);
                      }}
                    >
                      Retry authority retirement
                    </Button>
                  ) : null}
                </>
              ) : (
                <>
                  <p className="text-13 text-t2">
                    Retire generation{" "}
                    <span className="font-mono break-all">{rotation.retiringKid}</span> at your
                    authority, then confirm.
                  </p>
                  {canManage ? (
                    <Button
                      variant="ghost"
                      className="self-start"
                      disabled={pending}
                      data-testid="kbs-retire-confirm"
                      onClick={() => {
                        onConfirm(rotation.retiringKid);
                      }}
                    >
                      Confirm retired
                    </Button>
                  ) : null}
                </>
              )
            ) : canManage ? (
              <Button
                variant="ghost"
                className="self-start"
                disabled={pending || !rotation.converged}
                data-testid="kbs-retire"
                onClick={() => {
                  onRetire(rotation.retiringKid);
                }}
              >
                Retire old generation
              </Button>
            ) : null}
            {canManage && retirementError?.kid === rotation.retiringKid ? (
              <p
                role="alert"
                className="text-13 text-destructive wrap-anywhere"
                data-testid="kbs-retirement-error"
              >
                {retirementError.message}
              </p>
            ) : null}
          </div>
        ) : null}
      </SettingsSection>
      <SettingsSection
        title="Runtime stores"
        description="Every runtime must report its store state before an old generation can be retired."
      >
        {status.runtimes.some((runtime) => runtime.state === "old_key") ? (
          <p role="alert" className="rounded-8 bg-[var(--tone-attention-soft)] p-3 text-13 text-t1">
            A runtime store reports an old key. Inspect it before continuing; a retired key may no
            longer be available.
          </p>
        ) : null}
        {status.runtimes.length ? (
          <SettingsTable
            columns={[
              { key: "runtime", label: "Runtime" },
              { key: "storeKeyKid", label: "Store key" },
              { key: "state", label: "State" },
            ]}
            data-testid="kbs-runtime-stores"
          >
            {status.runtimes.map((runtime) => (
              <TableRow key={runtime.id}>
                <TableCell>{runtime.name}</TableCell>
                <TableCell className="font-mono text-12">{runtime.storeKeyKid ?? "—"}</TableCell>
                <TableCell>
                  {runtime.state === "old_key"
                    ? "old key"
                    : runtime.state === "not_reported"
                      ? "not reported"
                      : runtime.state}
                </TableCell>
              </TableRow>
            ))}
          </SettingsTable>
        ) : (
          <p className="text-13 text-t3">No runtimes serve this account.</p>
        )}
      </SettingsSection>
    </>
  );
}

/** Controlled form shared by the hosted confirmation and BYO registration dialogs. */
export function KbsRotationForm({
  accountId,
  expectedKid,
  hosted,
  draft,
  pending,
  asyncState,
  committed = false,
  error,
  onDraftChange,
  onSubmit,
  onInvalid,
  onCancel,
  formRef,
}: {
  accountId: string;
  expectedKid: string;
  hosted: boolean;
  draft: RotationDraft;
  pending: boolean;
  asyncState?: "idle" | "saving" | "saved" | "error";
  committed?: boolean;
  error: string | null;
  onDraftChange: (draft: RotationDraft) => void;
  onSubmit: (input: RotateInput) => void;
  onInvalid: (message: string) => void;
  onCancel: () => void;
  formRef?: Ref<HTMLFormElement>;
}) {
  return (
    <form
      ref={formRef}
      className="grid gap-4"
      data-testid="kbs-rotation-form"
      data-kid={expectedKid}
      onSubmit={(event) => {
        event.preventDefault();
        if (pending || committed) return;
        if (hosted) {
          onSubmit({ accountId, expectedKid });
          return;
        }
        const parsed = rotationBundleSchema.safeParse({
          kid: draft.kid.trim(),
          publicKey: draft.publicKey.trim(),
          signature: draft.signature.trim(),
        });
        if (!parsed.success) {
          onInvalid("Enter a valid key ID, public key and authority signature.");
          return;
        }
        onSubmit({ accountId, expectedKid, bundle: parsed.data });
      }}
    >
      <p className="text-13 text-t2">
        Current generation: <span className="font-mono break-all">{expectedKid}</span>
      </p>
      {!hosted ? (
        <>
          <DialogField label="New key ID (kid)" htmlFor="kbs-rotation-kid">
            <Input
              id="kbs-rotation-kid"
              data-testid="kbs-rotation-kid"
              value={draft.kid}
              data-async={asyncState}
              autoComplete="off"
              onChange={(event) => {
                onDraftChange({ ...draft, kid: event.target.value });
              }}
            />
          </DialogField>
          <DialogField label="Public key" htmlFor="kbs-rotation-public-key">
            <Input
              id="kbs-rotation-public-key"
              data-testid="kbs-rotation-public-key"
              value={draft.publicKey}
              data-async={asyncState}
              autoComplete="off"
              onChange={(event) => {
                onDraftChange({ ...draft, publicKey: event.target.value });
              }}
            />
          </DialogField>
          <DialogField label="Authority signature" htmlFor="kbs-rotation-signature">
            <Textarea
              id="kbs-rotation-signature"
              data-testid="kbs-rotation-signature"
              value={draft.signature}
              data-async={asyncState}
              className="min-h-24 font-mono text-12"
              onChange={(event) => {
                onDraftChange({ ...draft, signature: event.target.value });
              }}
            />
          </DialogField>
        </>
      ) : null}
      {error ? (
        <p
          role="alert"
          className="text-13 text-destructive wrap-anywhere"
          data-testid="kbs-rotation-error"
        >
          {error}
        </p>
      ) : null}
      <DialogFooter>
        <Button type="button" variant="outline" disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          disabled={
            pending ||
            committed ||
            (!hosted && (!draft.kid.trim() || !draft.publicKey.trim() || !draft.signature.trim()))
          }
          data-testid="kbs-rotation-submit"
        >
          <PendingIcon pending={asyncState === "saving"} icon={RotateCw} />
          Rotate key
        </Button>
      </DialogFooter>
    </form>
  );
}

export function KbsSettingsPanel({
  accountId,
  canManage,
}: {
  accountId: string;
  canManage: boolean;
}) {
  const utils = trpc.useUtils();
  const status = trpc.account.kbsStatus.useQuery({ accountId }, { refetchInterval: 5_000 });
  const [bundle, setBundle] = useState("");
  const [bundleError, setBundleError] = useState<{ message: string; field: boolean } | null>(null);
  const [provisioningError, setProvisioningError] = useState<string | null>(null);
  const [rotationError, setRotationError] = useState<{ message: string; field: boolean } | null>(
    null,
  );
  const [retirementError, setRetirementError] = useState<{ kid: string; message: string } | null>(
    null,
  );
  const bundleFieldRef = useRef<HTMLTextAreaElement>(null);
  const retryButtonRef = useRef<HTMLButtonElement>(null);
  const rotationFormRef = useRef<HTMLFormElement>(null);
  const progressRef = useRef<HTMLDivElement>(null);
  const [rotationKid, setRotationKid] = useState<string | null>(null);
  const [draft, setDraft] = useState(EMPTY_ROTATION);
  const [keepBundle, setKeepBundle] = useState(false);
  const [rotationCommitted, setRotationCommitted] = useState(false);
  const registration = useEditorSubmission(`kbs-register:${accountId}`);
  const rotation = useEditorSubmission(`kbs-rotate:${accountId}`);
  const refresh = async (message: string) => {
    await Promise.all([
      utils.account.kbsStatus.invalidate({ accountId }),
      utils.account.publicKey.invalidate({ accountId }),
      utils.runtime.envSealingKey.invalidate(),
      utils.runtime.authSealingKey.invalidate(),
    ]);
    toast.success(message);
  };
  // A refusal can advance custody (for example to awaiting authority),
  // so route it against the refreshed status and the still-visible control.
  const statusAfterFailure = async () => {
    await utils.account.kbsStatus.invalidate({ accountId });
    return utils.account.kbsStatus.getData({ accountId });
  };
  const retry = trpc.account.retryHostedKey.useMutation({
    onSuccess: () => {
      setProvisioningError(null);
      return refresh("Account key registered");
    },
    onError: async (failure) => {
      const current = await statusAfterFailure();
      const message = kbsSettingsErrorMessage(failure.message);
      if (current?.pending && current.hosted && actionSurfaceIsVisible(retryButtonRef.current)) {
        setProvisioningError(message);
      } else {
        toast.error(message);
      }
    },
  });
  const register = trpc.account.registerKbsKey.useMutation({
    onSuccess: async () => {
      setBundleError(null);
      // Keep a newer key draft mounted even when the refreshed account no
      // longer requires registration. The registered key is immutable here.
      setKeepBundle(true);
      await refresh("Account key registered");
      if (registration.matches()) {
        setBundle("");
        setKeepBundle(false);
      }
    },
    onError: async (failure) => {
      const current = await statusAfterFailure();
      const field = failure.message === "Invalid account key bundle";
      if (field && !registration.matches()) return;
      const message = kbsSettingsErrorMessage(failure.message);
      if (current?.pending && !current.hosted && actionSurfaceIsVisible(bundleFieldRef.current)) {
        setBundleError({ message, field });
      } else {
        toast.error(message);
      }
    },
  });
  const rotate = trpc.account.rotateKbsKey.useMutation({
    onSuccess: async () => {
      setRotationError(null);
      await refresh("Account key rotation started");
      if (rotation.matches()) setRotationKid(null);
      else setRotationCommitted(true);
    },
    onError: async (failure, { expectedKid }) => {
      await statusAfterFailure();
      const field = failure.message === "Invalid account key bundle";
      if (field && !rotation.matches()) return;
      const message = kbsSettingsErrorMessage(failure.message);
      const form = rotationFormRef.current;
      if (actionSurfaceIsVisible(form) && form?.dataset.kid === expectedKid)
        setRotationError({ message, field });
      else toast.error(message);
    },
  });
  const retirementFailed = async (failure: { message: string }, { kid }: { kid: string }) => {
    const current = await statusAfterFailure();
    const message = kbsSettingsErrorMessage(failure.message);
    if (current?.rotation?.retiringKid === kid && actionSurfaceIsVisible(progressRef.current)) {
      setRetirementError({ kid, message });
    } else {
      toast.error(message);
    }
  };
  const retire = trpc.account.retireKbsKey.useMutation({
    onSuccess: (result) => {
      setRetirementError(null);
      return refresh(
        result.phase === "retired"
          ? "Old generation retired"
          : "Retire the generation at your authority, then confirm",
      );
    },
    onError: retirementFailed,
  });
  const confirm = trpc.account.confirmKbsRetirement.useMutation({
    onSuccess: () => {
      setRetirementError(null);
      return refresh("Old generation retired");
    },
    onError: retirementFailed,
  });
  if (status.error && !status.data)
    return (
      <SettingsSection title="Key custody">
        <p role="alert" className="text-13 text-destructive">
          {kbsSettingsErrorMessage(status.error.message)}
        </p>
      </SettingsSection>
    );
  if (!status.data?.url) return null;
  const data = status.data;
  const pending =
    retry.isPending ||
    register.isPending ||
    rotate.isPending ||
    retire.isPending ||
    confirm.isPending;
  function submit() {
    if (pending || !data.pending) return;
    try {
      const parsed = accountKeyBundleSchema.parse(JSON.parse(bundle));
      setBundleError(null);
      registration.submit(() => register.mutateAsync({ accountId, bundle: parsed }));
    } catch {
      setBundleError({ message: "Paste a valid signed account key bundle", field: true });
    }
  }
  const form =
    rotationKid && canManage ? (
      <KbsRotationForm
        accountId={accountId}
        expectedKid={rotationKid}
        hosted={data.hosted}
        draft={draft}
        pending={pending}
        asyncState={rotation.asyncProps["data-async"]}
        committed={rotationCommitted}
        error={rotationError?.message ?? null}
        formRef={rotationFormRef}
        onDraftChange={(next) => {
          rotation.changed();
          setRotationError((current) => (current?.field ? null : current));
          setDraft(next);
        }}
        onSubmit={(input) => {
          setRotationError(null);
          rotation.submit(() => rotate.mutateAsync(input));
        }}
        onInvalid={(message) => {
          setRotationError({ message, field: true });
        }}
        onCancel={() => {
          if (pending) return;
          rotation.changed();
          setRotationKid(null);
        }}
      />
    ) : null;
  const changeDialog = (open: boolean) => {
    if (!open && !pending) setRotationKid(null);
  };
  return (
    <>
      <SettingsSection
        title="Key custody"
        description="Account keys are held by this account's KBS."
      >
        <SettingsRow label="Account ID">
          <span className="text-13 font-mono break-all">{accountId}</span>
        </SettingsRow>
        <SettingsRow label="KBS URL">
          <span className="text-13 break-all">{data.url}</span>
        </SettingsRow>
        <SettingsRow label="Trust anchor">
          <pre className="text-12 whitespace-pre-wrap break-all">
            {JSON.stringify(data.trustAnchor, null, 2)}
          </pre>
        </SettingsRow>
        {status.error ? (
          <p role="alert" className="text-13 text-destructive">
            {kbsSettingsErrorMessage(status.error.message)}
          </p>
        ) : null}
        {data.pending || keepBundle ? (
          <>
            <p
              role="status"
              className="rounded-8 bg-[var(--tone-attention-soft)] p-3 text-13 text-t1"
            >
              {data.pending
                ? "KBS key not registered. Register the account key before creating runtimes or sealing secrets."
                : "Account key registered. To change it, start a key rotation."}
            </p>
            {canManage ? (
              data.hosted ? (
                <div>
                  <Button
                    ref={retryButtonRef}
                    variant="ghost"
                    disabled={pending}
                    onClick={() => {
                      setProvisioningError(null);
                      retry.mutate({ accountId });
                    }}
                  >
                    Retry provisioning
                  </Button>
                  {provisioningError ? (
                    <p
                      role="alert"
                      className="text-13 text-destructive wrap-anywhere"
                      data-testid="kbs-provisioning-error"
                    >
                      {provisioningError}
                    </p>
                  ) : null}
                </div>
              ) : (
                <>
                  <label className="text-13 text-t2" htmlFor="kbs-bundle">
                    Signed account key bundle
                  </label>
                  <Textarea
                    ref={bundleFieldRef}
                    id="kbs-bundle"
                    aria-invalid={bundleError?.field ? true : undefined}
                    aria-describedby={bundleError ? "kbs-bundle-error" : undefined}
                    className="min-h-28 text-13 font-mono"
                    value={bundle}
                    onChange={(event) => {
                      registration.changed();
                      setBundleError((current) => (current?.field ? null : current));
                      setBundle(event.target.value);
                    }}
                    {...registration.asyncProps}
                  />
                  <FieldError id="kbs-bundle-error" message={bundleError?.message} />
                  <Button
                    variant="ghost"
                    disabled={pending || !data.pending || !bundle.trim()}
                    onClick={submit}
                  >
                    <PendingIcon
                      pending={registration.asyncProps["data-async"] === "saving"}
                      icon={KeyRound}
                    />
                    Register account key
                  </Button>
                </>
              )
            ) : null}
          </>
        ) : (
          <p className="text-13 text-t3">Account key registered</p>
        )}
      </SettingsSection>
      <KbsKeyGenerations
        status={data}
        canManage={canManage}
        pending={pending}
        retirementError={retirementError}
        progressRef={canManage ? progressRef : undefined}
        onRotate={(kid) => {
          setRotationCommitted(false);
          setDraft(EMPTY_ROTATION);
          setRotationError(null);
          setRotationKid(kid);
        }}
        onRetire={(kid) => {
          setRetirementError(null);
          retire.mutate({ accountId, kid });
        }}
        onConfirm={(kid) => {
          setRetirementError(null);
          confirm.mutate({ accountId, kid });
        }}
      />
      {canManage && data.hosted ? (
        <AlertDialog open={rotationKid !== null} onOpenChange={changeDialog}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Rotate account key?</AlertDialogTitle>
              <AlertDialogDescription>
                The authority will create a new generation and keep the old key available until
                migration is complete. Restart encrypted runtimes before retiring the old key.
              </AlertDialogDescription>
            </AlertDialogHeader>
            {form}
          </AlertDialogContent>
        </AlertDialog>
      ) : canManage ? (
        <Dialog open={rotationKid !== null} onOpenChange={changeDialog}>
          <DialogContent showCloseButton={!pending}>
            <DialogHeader>
              <DialogTitle>Register a new key generation</DialogTitle>
              <DialogDescription>
                First create the new generation at your authority while keeping the old one
                available. Paste its signed public bundle below.
              </DialogDescription>
            </DialogHeader>
            {form}
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}
