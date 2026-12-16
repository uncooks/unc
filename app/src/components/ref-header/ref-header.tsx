"use client";

import type { ComponentProps, MouseEvent, ReactElement, ReactNode } from "react";
import Link from "next/link";
import { ArrowUpRight, Maximize2, Minimize2, MoreHorizontal, Shrink, X } from "lucide-react";
import { CopyableRef } from "@/components/copyable-ref";
import { DialogClose, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { DrawerClose, DrawerDescription, DrawerTitle } from "@/components/ui/drawer";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger, useCoarsePointer } from "@/components/ui/tooltip";
import { REF_HEADER_KIND_ICON, type RefHeaderKind } from "@/lib/ref-header-kind";
import { cn } from "@/lib/utils";
import { resolveHeaderRef, useRefDrawer, useRequestedRef } from "./ref-contexts";

export type RefHeaderSurface = "drawer" | "dialog";

export interface RefHeaderExpand {
  expanded: boolean;
  onToggle: () => void;
  /** Visible text beside the icon ("Review"). The accessible name never changes. */
  label?: ReactNode;
  /** `drawer` widens a drawer; `maximize` fills the viewport with a dialog. */
  mode?: "drawer" | "maximize";
  className?: string;
}

export interface RefHeaderProps {
  /** Picks the Title, Description and Close primitives. */
  surface: RefHeaderSurface;
  kind: RefHeaderKind;
  /** The strip's label, and the accessible title of a kind-only header. */
  kindLabel: string;
  /** The Title primitive's text when the visible title is not text (an input). */
  accessibleTitle?: string;
  /** Omitted for a kind-titled surface (todo, plan, result…): no title row. */
  title?: ReactNode;
  /** Before the title: a status dot, a history icon, a tree glyph. */
  lead?: ReactNode;
  /** After the title; wraps under it rather than taking its width. */
  badges?: ReactNode;
  /** Above the title: the related-task chain. */
  chain?: ReactNode;
  /**
   * The surface's identity. `undefined`: unresolved, so a drawer shows the href
   * it was opened from (a dialog, `requestedRef`). A string: that ref. `null`:
   * the loaded view names no single entity, so there is no ref line.
   */
  refValue?: string | null;
  /** Shown in place of `refValue`, which is still what gets copied (a short sha). */
  refDisplay?: string;
  /** The ref's page elsewhere (the git provider), as a link beside the copy. */
  refHref?: string;
  /**
   * Dialogs only. A dialog never reads a drawer's requested href, so one opened
   * from an href is handed it.
   */
  requestedRef?: string | null;
  /** Beside the ref: state chips and short facts. */
  facts?: ReactNode;
  /** The Description primitive's text. Without it the ref line describes the surface. */
  description?: ReactNode;
  /** Controls that change what the surface shows. In the strip when wide, under the ref line when narrow. */
  viewControls?: ReactNode;
  /** `RefHeaderAction`s and a `RefHeaderMenu`. */
  actions?: ReactNode;
  /** Wins over the drawer's own expand. `false` shows none. */
  expand?: RefHeaderExpand | false;
  /** Whether to render the close X. Defaults on for a dialog, and for a drawer header inside `RefDrawerContent`. */
  close?: boolean;
  className?: string;
  "data-testid"?: string;
  /** Overlays the header's bottom edge (a section strip). */
  children?: ReactNode;
}

/** The kind label's look on the Title primitive, whose own type utilities it must replace. */
const KIND_LABEL_CLASS =
  "sect min-w-0 truncate font-mono text-11 leading-4 font-normal tracking-[0.11em] text-t2 uppercase";
const TITLE_CLASS =
  "ref-header-title font-sans text-16 leading-[1.3] font-semibold text-t1 line-clamp-2";
const DESCRIPTION_CLASS = "ref-header-description text-13 leading-[1.45] text-t2 line-clamp-3";
const META_CLASS = "ref-header-meta text-12 leading-[18px] text-t3";

function HeaderTitle({
  surface,
  className,
  children,
}: {
  surface: RefHeaderSurface;
  className: string;
  children: ReactNode;
}) {
  return surface === "dialog" ? (
    <DialogTitle className={className}>{children}</DialogTitle>
  ) : (
    <DrawerTitle className={className}>{children}</DrawerTitle>
  );
}

/** Always a block element: a ref line and its chips are not phrasing content. */
function HeaderDescription({
  surface,
  className,
  children,
}: {
  surface: RefHeaderSurface;
  className: string;
  children?: ReactNode;
}) {
  return surface === "dialog" ? (
    <DialogDescription className={className} render={<div />}>
      {children}
    </DialogDescription>
  ) : (
    <DrawerDescription className={className} asChild>
      <div>{children}</div>
    </DrawerDescription>
  );
}

/**
 * The header of every ref drawer and modal: a 40px strip naming the kind and
 * holding the controls, then an identity block (chain, title, ref line,
 * description).
 *
 * Exactly one Title and one Description, in every state. A kind-only surface's
 * strip label is its Title; with a `title`, the title is.
 */
export function RefHeader({
  surface,
  kind,
  kindLabel,
  accessibleTitle,
  title,
  lead,
  badges,
  chain,
  refValue,
  refDisplay,
  refHref,
  requestedRef,
  facts,
  description,
  viewControls,
  actions,
  expand: expandProp,
  close,
  className,
  "data-testid": testId,
  children,
}: RefHeaderProps) {
  const drawerContext = useRefDrawer();
  const requestedInDrawer = useRequestedRef();
  // A dialog is never steered by a drawer it happens to be rendered inside.
  const drawer = surface === "drawer" ? drawerContext : null;
  const shownRef = resolveHeaderRef(
    refValue,
    surface === "dialog" ? (requestedRef ?? null) : requestedInDrawer,
  );
  const expand: RefHeaderExpand | null =
    expandProp === false
      ? null
      : (expandProp ??
        (drawer?.expandable
          ? {
              expanded: drawer.expanded,
              onToggle: () => {
                drawer.setExpanded(!drawer.expanded);
              },
              label: drawer.expandLabel,
              mode: "drawer",
            }
          : null));
  const showClose = close ?? (surface === "dialog" || drawer !== null);
  const KindIcon = REF_HEADER_KIND_ICON[kind];
  const kindOnly = title === undefined;

  const hasMeta = shownRef !== null || facts != null;
  const meta = hasMeta ? (
    <>
      {shownRef !== null ? (
        <CopyableRef value={shownRef} display={refDisplay} href={refHref} className="max-w-full" />
      ) : null}
      {facts}
    </>
  ) : null;
  const hasIdentity = chain != null || !kindOnly || hasMeta || description != null;

  return (
    <header
      className={cn("ref-header", className)}
      data-slot="ref-header"
      data-surface={surface}
      data-testid={testId}
    >
      <div className="ref-header-grid" data-identity={hasIdentity ? "true" : "false"}>
        <div className="ref-header-kind" data-slot="ref-header-kind">
          <KindIcon className="size-3.5 shrink-0" aria-hidden="true" />
          {kindOnly && accessibleTitle === undefined ? (
            <HeaderTitle surface={surface} className={KIND_LABEL_CLASS}>
              {kindLabel}
            </HeaderTitle>
          ) : (
            <span className={KIND_LABEL_CLASS}>{kindLabel}</span>
          )}
        </div>
        {viewControls != null ? (
          <div className="ref-header-view" data-slot="ref-header-view">
            {viewControls}
          </div>
        ) : null}
        <div className="ref-header-cluster" data-slot="ref-header-cluster">
          {actions}
          {expand ? <ExpandButton expand={expand} /> : null}
          {showClose ? <CloseButton surface={surface} /> : null}
        </div>
        {hasIdentity ? (
          <div
            className="ref-header-identity"
            data-slot="ref-header-identity"
            data-lead={lead != null && !kindOnly ? "" : undefined}
          >
            {chain != null ? <div className="ref-header-chain">{chain}</div> : null}
            {!kindOnly ? (
              <>
                {lead != null ? <div className="ref-header-lead">{lead}</div> : null}
                <div className="ref-header-title-row">
                  {accessibleTitle === undefined ? (
                    <HeaderTitle surface={surface} className={TITLE_CLASS}>
                      {title}
                    </HeaderTitle>
                  ) : (
                    <div className="ref-header-title-slot">{title}</div>
                  )}
                  {badges}
                </div>
              </>
            ) : null}
            {meta !== null && description == null ? (
              <HeaderDescription surface={surface} className={META_CLASS}>
                {meta}
              </HeaderDescription>
            ) : meta !== null ? (
              <div className={META_CLASS}>{meta}</div>
            ) : null}
            {description != null ? (
              <HeaderDescription surface={surface} className={DESCRIPTION_CLASS}>
                {description}
              </HeaderDescription>
            ) : null}
          </div>
        ) : null}
      </div>
      {/* The primitives each surface owes its accessible name: a visible title
          that is not text names itself here, and a header with nothing to
          describe still renders its Description. */}
      {accessibleTitle !== undefined ? (
        <HeaderTitle surface={surface} className="sr-only">
          {accessibleTitle}
        </HeaderTitle>
      ) : null}
      {meta === null && description == null ? (
        <HeaderDescription surface={surface} className="sr-only" />
      ) : null}
      {children}
    </header>
  );
}

function ExpandButton({ expand }: { expand: RefHeaderExpand }) {
  const coarse = useCoarsePointer();
  const maximize = expand.mode === "maximize";
  const name = maximize
    ? expand.expanded
      ? "Restore"
      : "Maximize"
    : expand.expanded
      ? "Collapse drawer"
      : "Expand drawer";
  const icon = expand.expanded ? (
    maximize ? (
      <Shrink className="size-3.5" aria-hidden="true" />
    ) : (
      <Minimize2 className="size-3.5" aria-hidden="true" />
    )
  ) : (
    <Maximize2 className="size-3.5" aria-hidden="true" />
  );
  const labelled = expand.label != null;
  return (
    <Tooltip disabled={coarse}>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={name}
            data-slot={maximize ? "dialog-maximize" : "drawer-expand"}
            className={cn(
              labelled ? "btn btn-ghost ref-header-labelled" : "iconbtn size-7 shrink-0",
              expand.className,
            )}
            onClick={expand.onToggle}
          />
        }
      >
        {icon}
        {labelled ? <span className="ref-header-label">{expand.label}</span> : null}
      </TooltipTrigger>
      <TooltipContent side="bottom">{labelled ? expand.label : name}</TooltipContent>
    </Tooltip>
  );
}

/**
 * A drawer's X is for touch only: a mouse has Escape and the backdrop, and a
 * corner X there competes with the expand control. A dialog always has one.
 */
function CloseButton({ surface }: { surface: RefHeaderSurface }) {
  const coarse = useCoarsePointer();
  const icon = <X className="size-3.5" aria-hidden="true" />;
  if (surface === "drawer") {
    return (
      <DrawerClose asChild>
        <button
          type="button"
          aria-label="Close"
          className="iconbtn ref-header-close ref-header-close-touch size-7 shrink-0"
        >
          {icon}
        </button>
      </DrawerClose>
    );
  }
  return (
    <Tooltip disabled={coarse}>
      <TooltipTrigger
        render={
          <DialogClose aria-label="Close" className="iconbtn ref-header-close size-7 shrink-0" />
        }
      >
        {icon}
      </TooltipTrigger>
      <TooltipContent side="bottom">Close</TooltipContent>
    </Tooltip>
  );
}

export interface RefHeaderActionProps {
  /** Tooltip and accessible name; also the visible text when `labelled`. */
  label: string;
  /** Defaults to ↗ for an `external` link. */
  icon?: ReactNode;
  href?: string;
  /** Opens `href` in a new tab. */
  external?: boolean;
  /** Makes `href` a download: the file name, or `true` for the server's. */
  download?: string | boolean;
  onClick?: (event: MouseEvent<HTMLElement>) => void;
  /** Shows the label beside the icon (Edit, Save). Below a 360px header only the icon shows. */
  labelled?: boolean;
  /** A labelled action's tier. */
  variant?: "ghost" | "primary";
  /** A toggle's state: `aria-pressed` and the lit look. */
  pressed?: boolean;
  disabled?: boolean;
  className?: string;
  "data-testid"?: string;
}

/** A header action: a 28px icon button with a tooltip, or a labelled button. */
export function RefHeaderAction({
  label,
  icon,
  href,
  external = false,
  download,
  onClick,
  labelled = false,
  variant = "ghost",
  pressed,
  disabled,
  className,
  "data-testid": testId,
}: RefHeaderActionProps) {
  const coarse = useCoarsePointer();
  const glyph =
    icon ?? (external ? <ArrowUpRight className="size-3.5" aria-hidden="true" /> : null);
  const classes = cn(
    labelled
      ? cn("btn ref-header-labelled", variant === "primary" ? "btn-primary" : "btn-ghost")
      : "iconbtn size-7 shrink-0",
    pressed && "on",
    className,
  );
  const shared = {
    "aria-label": label,
    "aria-pressed": pressed,
    className: classes,
    "data-testid": testId,
    onClick,
  };
  let element: ReactElement;
  if (href !== undefined && !disabled) {
    element =
      external || download !== undefined ? (
        <a
          {...shared}
          href={href}
          download={download === true ? "" : download}
          {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
        />
      ) : (
        <Link {...shared} href={href} prefetch={false} />
      );
  } else {
    element = <button type="button" {...shared} disabled={disabled} />;
  }
  return (
    <Tooltip disabled={coarse}>
      <TooltipTrigger render={element}>
        {glyph}
        {labelled ? <span className="ref-header-label">{label}</span> : null}
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

/** The ⋯ menu for a header's secondary actions; children are `DropdownMenuItem`s. */
export function RefHeaderMenu({
  label = "More actions",
  icon,
  open,
  onOpenChange,
  children,
  "data-testid": testId,
}: {
  label?: string;
  icon?: ReactNode;
  open?: boolean;
  onOpenChange?: ComponentProps<typeof DropdownMenu>["onOpenChange"];
  children?: ReactNode;
  "data-testid"?: string;
}) {
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger
        className="iconbtn size-7 shrink-0"
        aria-label={label}
        data-testid={testId}
      >
        {icon ?? <MoreHorizontal className="size-3.5" aria-hidden="true" />}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}
