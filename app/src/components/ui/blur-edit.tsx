"use client";

import { useRef, useState, type ComponentProps } from "react";
import { Input } from "@/components/ui/input";
import type { AsyncWriteResult } from "@/lib/async-write-queue";

export function BlurEdit({
  value,
  save,
  skipBlur,
  ...props
}: Omit<ComponentProps<typeof Input>, "value" | "onChange" | "onBlur"> & {
  value: string;
  save: (draft: string) => Promise<AsyncWriteResult>;
  skipBlur?: (target: EventTarget | null) => boolean;
}) {
  const [draft, setDraft] = useState<string>();
  const version = useRef(0);
  return (
    <Input
      {...props}
      value={draft ?? value}
      onChange={(event) => {
        version.current += 1;
        setDraft(event.target.value);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
      onBlur={(event) => {
        if (draft === undefined) return;
        const submitted = draft;
        const attempt = ++version.current;
        setDraft(undefined);
        if (skipBlur?.(event.relatedTarget)) return;
        void save(submitted).then(({ ok }) => {
          if (!ok && version.current === attempt) setDraft(submitted);
        });
      }}
    />
  );
}
