"use client";

import { useState } from "react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import {
  Dialog,
  DialogOverlay,
  DialogPopup,
  DialogPortal,
  DialogTitle,
} from "@/components/ui/dialog";

/** A field that must take typing, then something to Tab to. */
function PopupFields({ name }: { name: string }) {
  return (
    <>
      <Input aria-label={`${name} field`} />
      <Button type="button" variant="outline">
        {name} next
      </Button>
    </>
  );
}

const triggerButton = <Button type="button" variant="outline" />;

/**
 * Every body-portaled popup primitive opened from inside a Vaul drawer. Each
 * one must take pointer presses and typing while the drawer's focus trap waits
 * underneath, and hand the trap back when it closes.
 */
export function DrawerPopupsFixture() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        onClick={() => {
          setOpen(true);
        }}
      >
        Open drawer
      </Button>
      <Drawer open={open} onOpenChange={setOpen} direction="right" shouldScaleBackground={false}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>Drawer popups</DrawerTitle>
            <DrawerDescription>Each popup holds a field that takes typing.</DrawerDescription>
          </DrawerHeader>
          <div className="flex flex-col items-start gap-2 px-4 pb-4">
            <Input aria-label="Drawer field" />

            <AlertDialog>
              <DialogPrimitive.Trigger render={triggerButton}>Alert dialog</DialogPrimitive.Trigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Alert dialog</AlertDialogTitle>
                </AlertDialogHeader>
                <PopupFields name="Alert dialog" />
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>

            <Popover>
              <PopoverTrigger render={triggerButton}>Popover</PopoverTrigger>
              <PopoverContent aria-label="Popover" side="bottom" align="start">
                <PopupFields name="Popover" />
              </PopoverContent>
            </Popover>

            <Popover>
              <PopoverTrigger render={triggerButton}>Kept popover</PopoverTrigger>
              <PopoverContent aria-label="Kept popover" side="bottom" align="start" keepMounted>
                <PopupFields name="Kept popover" />
              </PopoverContent>
            </Popover>

            <Sheet>
              <DialogPrimitive.Trigger render={triggerButton}>Sheet</DialogPrimitive.Trigger>
              <SheetContent side="right">
                <SheetHeader>
                  <SheetTitle>Sheet</SheetTitle>
                </SheetHeader>
                <div className="flex flex-col items-start gap-2 px-4">
                  <PopupFields name="Sheet" />
                </div>
              </SheetContent>
            </Sheet>

            <Dialog>
              <DialogPrimitive.Trigger render={triggerButton}>Raw dialog</DialogPrimitive.Trigger>
              <DialogPortal>
                <DialogOverlay />
                <DialogPopup className="fixed top-1/2 left-1/2 z-50 flex w-80 -translate-x-1/2 -translate-y-1/2 flex-col items-start gap-2 rounded-xl bg-popover p-4 text-sm text-popover-foreground shadow-[var(--shadow-panel)] ring-1 ring-foreground/10 outline-none">
                  <DialogTitle>Raw dialog</DialogTitle>
                  <PopupFields name="Raw dialog" />
                </DialogPopup>
              </DialogPortal>
            </Dialog>

            <Button type="button" variant="ghost">
              Drawer end
            </Button>
          </div>
        </DrawerContent>
      </Drawer>
    </>
  );
}
