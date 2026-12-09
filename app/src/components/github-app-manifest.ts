"use client";
import { trpc } from "@/components/providers";

export function postManifest(actionUrl: string, manifest: string): void {
  const form = document.createElement("form");
  form.method = "POST";
  form.action = actionUrl;
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "manifest";
  input.value = manifest;
  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
}
export function useStartGithubAppManifest() {
  return trpc.instanceAdmin.githubApp.startManifest.useMutation({
    onSuccess: ({ actionUrl, manifest }) => {
      postManifest(actionUrl, manifest);
    },
  });
}
