import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "../lib/utils";
import { Loader2 } from "../icons";
import { BRAND_GLASS_SURFACE } from "./gradientCircle";

const buttonVariants = cva(
  [
    "inline-flex items-center justify-center gap-2 whitespace-nowrap",
    "rounded-full text-sm font-medium cursor-pointer select-none",
    "transition-[background-color,border-color,color,transform] duration-200 ease-out",
    "outline-none focus-visible:ring-2 focus-visible:ring-ring/30 focus-visible:ring-offset-1 focus-visible:ring-offset-background",
    "disabled:pointer-events-none disabled:opacity-50 disabled:cursor-not-allowed",
    "[&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 [&_svg]:shrink-0 shrink-0",
  ].join(" "),
  {
    variants: {
      variant: {
        // Primary CTA — brand glass capsule
        default: [
          "relative font-semibold tracking-[0.005em]",
          BRAND_GLASS_SURFACE,
          "hover:brightness-110",
          "active:brightness-95 active:scale-[0.985]",
          "transition-[filter,transform] duration-200 ease-out",
        ].join(" "),

        // Success — uses design tokens
        success: [
          "relative text-success-foreground font-semibold tracking-[0.01em]",
          "bg-success",
          "border border-success/70",
          "shadow-sm",
          "hover:bg-success/90",
          "active:bg-success/80 active:scale-[0.98]",
        ].join(" "),

        // Destructive — uses design tokens
        destructive: [
          "relative text-destructive-foreground font-semibold tracking-[0.01em]",
          "bg-destructive",
          "border border-destructive/70",
          "shadow-sm",
          "hover:bg-destructive/90",
          "active:bg-destructive/80 active:scale-[0.98]",
        ].join(" "),

        // Outline — refined with subtle glassmorphism
        outline: [
          "relative font-medium",
          "text-foreground bg-muted/70 backdrop-blur-sm",
          "border border-border/70",
          "shadow-sm",
          "hover:bg-muted hover:border-border-hover",
          "active:scale-[0.985]",
          "dark:bg-surface-raised/90 dark:border-border-hover dark:hover:bg-surface-raised",
          "transition-[background-color,border-color,color,transform] duration-200 ease-out",
        ].join(" "),

        // Outline flat — transparent with thin border, no fill or shadow
        "outline-flat": [
          "font-medium",
          "text-muted-foreground/70 bg-transparent",
          "border border-border/70",
          "hover:text-foreground/80 hover:border-border hover:bg-foreground/3",
          "active:scale-[0.98]",
          "dark:border-white/10 dark:hover:bg-white/5 dark:hover:border-white/15",
        ].join(" "),

        // Secondary — uses design tokens
        secondary: [
          "relative font-medium",
          "text-foreground bg-secondary",
          "border border-border/70",
          "hover:bg-muted",
          "active:scale-[0.98]",
          "dark:text-foreground/90 dark:bg-white/8 dark:border-white/10 dark:hover:bg-white/12",
        ].join(" "),

        // Ghost — uses design tokens
        ghost: [
          "font-medium",
          "text-foreground",
          "hover:bg-muted",
          "active:scale-[0.98]",
          "dark:text-foreground/90 dark:hover:bg-white/8",
        ].join(" "),

        // Link — uses design tokens
        link: [
          "font-medium",
          "text-primary",
          "hover:text-primary/80 hover:underline",
          "underline-offset-4",
        ].join(" "),

        // Social button for auth flows - ultra-premium glassmorphism
        social: [
          "relative font-medium",
          "text-foreground bg-surface-1/80 backdrop-blur-xl",
          "border border-border/70",
          "shadow-sm gap-2",
          "hover:bg-surface-2/90 hover:border-border-hover hover:shadow",
          "active:scale-[0.985] active:shadow-sm",
          "dark:bg-surface-raised/80 dark:border-border-hover dark:hover:bg-surface-raised/95",
          "transition-[background-color,border-color,color,transform] duration-200 ease-out",
        ].join(" "),
      },
      size: {
        default: "h-10 px-4 py-2",
        sm: "h-8 px-3 text-xs gap-1.5",
        lg: "h-12 px-6 text-sm",
        // Icon buttons keep the 4px radius; the pill base is sized for text labels.
        icon: "size-10 rounded",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
);

// `loading` shows a spinner in place of the leading icon and blocks clicks without greying the label.
// An onClick that returns a promise gets the same treatment until it settles, so `onClick={() => save()}`
// is enough; `() => void save()` discards the promise and needs `loading` instead.
function Button({
  className,
  variant,
  size,
  asChild = false,
  loading = false,
  onClick,
  children,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
    loading?: boolean;
  }) {
  const [pending, setPending] = React.useState(false);
  const mounted = React.useRef(true);
  const inFlight = React.useRef(false); // sync guard: state lags one render behind a fast double click
  // Set on every mount: StrictMode (dev) unmounts and remounts once, which would leave it false for good
  // and the spinner stuck after the click's promise settles.
  React.useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);
  const busy = loading || pending;
  const Comp = asChild ? Slot : "button";

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (busy || inFlight.current) return e.preventDefault();
    const result = (onClick as ((e: React.MouseEvent<HTMLButtonElement>) => unknown) | undefined)?.(
      e
    );
    if (result instanceof Promise) {
      inFlight.current = true;
      setPending(true);
      const done = () => {
        inFlight.current = false;
        if (mounted.current) setPending(false);
      };
      result.then(done, done);
    }
  };

  return (
    <Comp
      data-slot="button"
      data-variant={variant ?? "default"}
      aria-busy={busy || undefined}
      className={cn(
        buttonVariants({ variant, size, className }),
        busy && "cursor-progress [&>svg:not([data-spinner])]:hidden"
      )}
      onClick={asChild ? onClick : handleClick}
      {...props}
    >
      {asChild ? (
        children
      ) : (
        <>
          {busy && <Loader2 data-spinner className="animate-spin" />}
          {children}
        </>
      )}
    </Comp>
  );
}

export { Button };
