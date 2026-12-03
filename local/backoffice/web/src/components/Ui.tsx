import { createContext, useCallback, useContext, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import type { AuthorTrend, ZoneLevel } from "../api.js";
import { IconAlertTriangle, IconArrowLeft, IconCheck, IconInfo, IconX } from "./Icons.js";

// ---- Toast notifications ----

export type ToastTone = "info" | "success" | "warning" | "error";

interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
}

interface ToastContextValue {
  push: (message: string, tone?: ToastTone) => void;
}

const ToastContext = createContext<ToastContextValue>({ push: () => {} });

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const nextId = useRef(1);

  const dismiss = useCallback((id: number) => {
    setItems((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const push = useCallback(
    (message: string, tone: ToastTone = "info") => {
      const id = nextId.current++;
      setItems((prev) => [...prev.slice(-3), { id, message, tone }]);
      window.setTimeout(() => dismiss(id), tone === "error" || tone === "warning" ? 6500 : 4000);
    },
    [dismiss],
  );

  return (
    <ToastContext.Provider value={{ push }}>
      {children}
      {items.length > 0 && (
        <div className="toast-stack" role="region" aria-label="Notifications" aria-live="polite">
          {items.map((t) => (
            <div key={t.id} className={`toast toast-${t.tone}`} role="status">
              <span className="toast-icon">
                {t.tone === "success" ? <IconCheck size={15} /> : t.tone === "error" || t.tone === "warning" ? <IconAlertTriangle size={15} /> : <IconInfo size={15} />}
              </span>
              <span className="toast-msg">{t.message}</span>
              <button type="button" className="toast-close" aria-label="Dismiss notification" onClick={() => dismiss(t.id)}>
                <IconX size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
    </ToastContext.Provider>
  );
}

export function useToast() {
  return useContext(ToastContext);
}

// ---- Page header ----

export function PageHeader({
  title,
  subtitle,
  badge,
  back,
  actions,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  badge?: ReactNode;
  back?: { label: string; onClick: () => void };
  actions?: ReactNode;
}) {
  return (
    <header className="page-header">
      <div className="page-header-left">
        {back && (
          <button type="button" className="back-btn" onClick={back.onClick}>
            <IconArrowLeft size={14} />
            <span>{back.label}</span>
          </button>
        )}
        <div className="page-title-row">
          <h1 className="page-title">{title}</h1>
          {badge}
        </div>
        {subtitle && <div className="page-subtitle">{subtitle}</div>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  );
}

// ---- KPI stat cards ----

export function StatGrid({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={className ? `stat-grid ${className}` : "stat-grid"}>{children}</div>;
}

export function StatCard({
  label,
  value,
  hint,
  tone = "default",
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  tone?: "default" | "green" | "amber" | "red" | "accent";
}) {
  return (
    <div className={`stat-card stat-${tone}`}>
      <div className="stat-label">{label}</div>
      <div className="stat-value tabular">{value}</div>
      {hint && <div className="stat-hint">{hint}</div>}
    </div>
  );
}

// ---- Card container ----

export function Card({
  title,
  subtitle,
  actions,
  padded = true,
  interactive = false,
  onClick,
  className,
  children,
}: {
  title?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  padded?: boolean;
  interactive?: boolean;
  onClick?: () => void;
  className?: string;
  children: ReactNode;
}) {
  const classes = ["card", padded ? "card-padded" : "card-flush", interactive || onClick ? "card-interactive" : "", className ?? ""].filter(Boolean).join(" ");
  return (
    <section
      className={classes}
      onClick={onClick}
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={
        onClick
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onClick();
              }
            }
          : undefined
      }
    >
      {(title || subtitle || actions) && (
        <div className="card-header">
          <div className="card-header-text">
            {title && <h2 className="card-title">{title}</h2>}
            {subtitle && <p className="card-subtitle">{subtitle}</p>}
          </div>
          {actions && <div className="card-actions">{actions}</div>}
        </div>
      )}
      <div className={padded ? "card-body" : "card-body-flush"}>{children}</div>
    </section>
  );
}

// ---- Badges ----

export type BadgeTone = "neutral" | "accent" | "green" | "amber" | "red" | "purple";

export function Badge({
  tone = "neutral",
  mono = false,
  dot = false,
  title,
  className,
  children,
}: {
  tone?: BadgeTone;
  mono?: boolean;
  dot?: boolean;
  title?: string;
  className?: string;
  children: ReactNode;
}) {
  const classes = ["badge", `badge-${tone}`, mono ? "mono" : "", className ?? ""].filter(Boolean).join(" ");
  return (
    <span className={classes} title={title}>
      {dot && <span className="badge-dot" aria-hidden="true" />}
      {children}
    </span>
  );
}

export function scoreTone(score: number, threshold = 80): BadgeTone {
  if (score >= threshold) return "green";
  if (score >= Math.max(0, threshold - 20)) return "amber";
  return "red";
}

export function ScoreBadge({
  score,
  threshold = 80,
  size = "md",
  showTotal = true,
}: {
  score: number;
  threshold?: number;
  size?: "sm" | "md" | "lg";
  showTotal?: boolean;
}) {
  const tone = scoreTone(score, threshold);
  return (
    <span className={`score-pill score-pill-${tone} score-pill-${size} tabular`}>
      <strong>{score}</strong>
      {showTotal && <span className="score-total">/100</span>}
    </span>
  );
}

export function SeverityBadge({ severity }: { severity: "minor" | "major" | "critical" }) {
  const tone: BadgeTone = severity === "critical" ? "red" : severity === "major" ? "amber" : "neutral";
  return (
    <Badge tone={tone} dot>
      {severity}
    </Badge>
  );
}

const TREND_META: Record<AuthorTrend["label"], { text: string; tone: BadgeTone; symbol: string }> = {
  improving: { text: "Improving", tone: "green", symbol: "↗" },
  declining: { text: "Declining", tone: "red", symbol: "↘" },
  stable: { text: "Stable", tone: "neutral", symbol: "→" },
  "insufficient-data": { text: "Insufficient data", tone: "neutral", symbol: "·" },
};

export function TrendBadge({ label }: { label: AuthorTrend["label"] }) {
  const meta = TREND_META[label];
  return (
    <Badge tone={meta.tone} className={`trend-${label}`}>
      <span aria-hidden="true">{meta.symbol}</span> {meta.text}
    </Badge>
  );
}

export function ZoneLevelBadge({ level, label }: { level: ZoneLevel; label?: string }) {
  return (
    <Badge tone={level} dot>
      {label ?? level}
    </Badge>
  );
}

// ---- Buttons ----

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md";
  loading?: boolean;
}

export function Button({ variant = "secondary", size = "md", loading = false, disabled, className, type = "button", children, ...rest }: ButtonProps) {
  const classes = ["btn", `btn-${variant}`, `btn-${size}`, loading ? "btn-loading" : "", className ?? ""].filter(Boolean).join(" ");
  return (
    <button type={type} className={classes} disabled={disabled || loading} {...rest}>
      {loading && <span className="spinner" aria-hidden="true" />}
      {children}
    </button>
  );
}

// ---- Tabs ----

export function Tabs<T extends string>({
  items,
  value,
  onChange,
}: {
  items: { id: T; label: string; badge?: ReactNode; icon?: ReactNode }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div className="tabs" role="tablist">
      {items.map((item) => {
        const active = item.id === value;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={active}
            className={`tab ${active ? "tab-active" : ""}`}
            onClick={() => onChange(item.id)}
          >
            {item.icon}
            <span>{item.label}</span>
            {item.badge}
          </button>
        );
      })}
    </div>
  );
}

// ---- Filter bar ----

export function FilterBar({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="filter-bar">
      <div className="filter-bar-controls">{children}</div>
      {right && <div className="filter-bar-right">{right}</div>}
    </div>
  );
}

// ---- Feedback states ----

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      {icon && <div className="empty-state-icon">{icon}</div>}
      <h3 className="empty-state-title">{title}</h3>
      {description && <p className="empty-state-desc">{description}</p>}
      {action && <div className="empty-state-action">{action}</div>}
    </div>
  );
}

export function ErrorBanner({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="alert alert-error" role="alert">
      <IconAlertTriangle size={16} />
      <span className="alert-text">{message}</span>
      {onRetry && (
        <Button size="sm" variant="secondary" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

export function LoadingSkeleton({ rows = 5, variant = "table" }: { rows?: number; variant?: "table" | "cards" | "detail" }) {
  if (variant === "cards") {
    return (
      <div className="skeleton-stack" aria-busy="true" aria-label="Loading">
        {Array.from({ length: rows }).map((_, i) => (
          <div key={i} className="skeleton-card">
            <div className="skeleton-line" style={{ width: "35%" }} />
            <div className="skeleton-line" style={{ width: "85%" }} />
            <div className="skeleton-line" style={{ width: "60%" }} />
          </div>
        ))}
      </div>
    );
  }
  if (variant === "detail") {
    return (
      <div className="skeleton-stack" aria-busy="true" aria-label="Loading">
        <div className="skeleton-line skeleton-title" style={{ width: "45%" }} />
        <div className="stat-grid">
          <div className="skeleton-card" style={{ height: 76 }} />
          <div className="skeleton-card" style={{ height: 76 }} />
          <div className="skeleton-card" style={{ height: 76 }} />
        </div>
        <div className="skeleton-card" style={{ height: 210 }} />
      </div>
    );
  }
  return (
    <div className="card card-flush" aria-busy="true" aria-label="Loading">
      <div className="skeleton-table">
        {Array.from({ length: rows }).map((_, i) => (
          <div key={i} className="skeleton-row">
            <div className="skeleton-line" style={{ width: "22%" }} />
            <div className="skeleton-line" style={{ width: "36%" }} />
            <div className="skeleton-line" style={{ width: "16%" }} />
            <div className="skeleton-line" style={{ width: "14%" }} />
          </div>
        ))}
      </div>
    </div>
  );
}
