import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Settings2 } from "lucide-react";
import { PROVIDERS, providerProfile, type ProviderId } from "../shared/providers.js";

type Props = {
  provider: ProviderId;
  retired: boolean;
  locked: boolean;
  busy: boolean;
  select: (provider: ProviderId) => void;
  newChat: () => void;
  settings: () => void;
};

export function ModelPicker({ provider, retired, locked, busy, select, newChat, settings }: Props) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const label = retired ? "Pro（历史）" : providerProfile(provider).label;
  const detail = provider === "deepseek" ? "自动思考" : "思考";
  function close() {
    setOpen(false);
    trigger.current?.focus();
  }
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  return <div className="model-control" ref={root}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}
    onKeyDown={e => {
      if (open && e.key === "Escape") { e.stopPropagation(); close(); }
      if (open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault();
        const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>(".model-list button:enabled"));
        const index = items.findIndex(item => item === document.activeElement);
        const next = e.key === "ArrowDown" ? index + 1 : index === -1 ? items.length - 1 : index - 1;
        items[(next + items.length) % items.length]?.focus();
      }
    }}>
    <button className="model-picker" ref={trigger} aria-expanded={open} aria-controls={open ? "model-list" : undefined}
      title={label} onClick={() => setOpen(!open)}>
      <span>{label}</span>{!retired && <small>{detail}</small>}<ChevronDown size={12} />
    </button>
    {open && <div className="model-list" id="model-list" role="group" aria-label="选择模型">
      <div className="model-heading">选择模型</div>
      {PROVIDERS.map(id => {
        const model = providerProfile(id);
        const selected = !retired && provider === id;
        return <button key={model.id} aria-pressed={selected} disabled={busy || locked}
          onClick={() => { close(); if (!selected) select(id); }}>
          {model.label}{selected && <Check size={15} aria-hidden="true" />}
        </button>;
      })}
      {busy ? <p>任务结束后可选择模型</p> : locked &&
        <button onClick={() => { close(); newChat(); }}>新建聊天切换模型</button>}
      <button className="model-settings" onClick={() => { close(); settings(); }}>
        模型与密钥设置<Settings2 size={14} />
      </button>
    </div>}
  </div>;
}
