import * as React from "react";
import {
  XMarkIcon,
  ExclamationTriangleIcon,
  CheckCircleIcon,
  InformationCircleIcon,
  QuestionMarkCircleIcon,
} from "@heroicons/react/24/outline";

// アプリ全体で使う「お知らせ / 確認モーダル」。ネイティブの window.alert() / window.confirm() を置き換える。
// どのコンポーネントからでも useAlert() / useConfirm() で呼び出せる（Provider は root で app 全体を包む）。
//
//   const showAlert = useAlert();
//   showAlert("保存しました", { variant: "success" });
//   showAlert("退出させられました", { onClose: () => (location.href = "/spaces") });
//
//   const confirm = useConfirm();
//   if (await confirm("削除しますか？", { variant: "error" })) { ...実行... }

export type AlertVariant = "info" | "success" | "error";
export type AlertOptions = {
  title?: string;
  variant?: AlertVariant;
  confirmLabel?: string;
  // モーダルを閉じた（OK/×/背景/Escで確定）ときに実行する処理。
  // ネイティブ alert() 直後に行っていた画面遷移などをここに移す。
  onClose?: () => void;
};
type AlertItem = AlertOptions & { message: React.ReactNode };
type ShowAlert = (message: React.ReactNode, options?: AlertOptions) => void;

export type ConfirmVariant = "info" | "warning" | "error";
export type ConfirmOptions = {
  title?: string;
  variant?: ConfirmVariant;
  confirmLabel?: string;
  cancelLabel?: string;
};
// 確認結果を Promise<boolean> で返す。true = 承諾 / false = キャンセル（×・背景・Esc含む）。
type ShowConfirm = (message: React.ReactNode, options?: ConfirmOptions) => Promise<boolean>;
type ConfirmItem = ConfirmOptions & { message: React.ReactNode; resolve: (ok: boolean) => void };

export type PromptOptions = {
  title?: string;
  variant?: ConfirmVariant;
  confirmLabel?: string;
  cancelLabel?: string;
  placeholder?: string;
  /** 入力必須にするか（false のとき空欄でも確定できる） */
  required?: boolean;
};
// 入力結果を Promise<string | null> で返す。null = キャンセル（×・背景・Esc含む）。
type ShowPrompt = (message: React.ReactNode, options?: PromptOptions) => Promise<string | null>;
type PromptItem = PromptOptions & { message: React.ReactNode; resolve: (value: string | null) => void };

const AlertContext = React.createContext<ShowAlert | null>(null);
const ConfirmContext = React.createContext<ShowConfirm | null>(null);
const PromptContext = React.createContext<ShowPrompt | null>(null);

export function useAlert(): ShowAlert {
  const ctx = React.useContext(AlertContext);
  if (!ctx) throw new Error("useAlert は <AlertProvider> の内側で使用してください");
  return ctx;
}

export function useConfirm(): ShowConfirm {
  const ctx = React.useContext(ConfirmContext);
  if (!ctx) throw new Error("useConfirm は <AlertProvider> の内側で使用してください");
  return ctx;
}

/** 確認＋一行入力（例: 凍結理由）。window.prompt の置き換え。 */
export function usePrompt(): ShowPrompt {
  const ctx = React.useContext(PromptContext);
  if (!ctx) throw new Error("usePrompt は <AlertProvider> の内側で使用してください");
  return ctx;
}

const ALERT_VARIANT: Record<AlertVariant, { Icon: typeof InformationCircleIcon; color: string; border: string; btn: string }> = {
  info: { Icon: InformationCircleIcon, color: "text-indigo-400", border: "border-indigo-500/60", btn: "bg-indigo-600 hover:bg-indigo-500" },
  success: { Icon: CheckCircleIcon, color: "text-emerald-400", border: "border-emerald-500/60", btn: "bg-emerald-600 hover:bg-emerald-500" },
  error: { Icon: ExclamationTriangleIcon, color: "text-rose-400", border: "border-rose-500/60", btn: "bg-rose-600 hover:bg-rose-500" },
};

const CONFIRM_VARIANT: Record<ConfirmVariant, { Icon: typeof InformationCircleIcon; color: string; border: string; btn: string }> = {
  info: { Icon: QuestionMarkCircleIcon, color: "text-indigo-400", border: "border-indigo-500/60", btn: "bg-indigo-600 hover:bg-indigo-500" },
  warning: { Icon: ExclamationTriangleIcon, color: "text-amber-400", border: "border-amber-500/60", btn: "bg-amber-500 hover:bg-amber-400 text-slate-900" },
  error: { Icon: ExclamationTriangleIcon, color: "text-rose-400", border: "border-rose-500/60", btn: "bg-rose-600 hover:bg-rose-500" },
};

export function AlertProvider({ children }: { children: React.ReactNode }) {
  const [item, setItem] = React.useState<AlertItem | null>(null);
  const [confirmItem, setConfirmItem] = React.useState<ConfirmItem | null>(null);
  const [promptItem, setPromptItem] = React.useState<PromptItem | null>(null);

  const showAlert = React.useCallback<ShowAlert>((message, options) => {
    setItem({ message, variant: options?.variant ?? "info", ...options });
  }, []);

  const closeAlert = React.useCallback(() => {
    setItem((cur) => {
      // onClose はレンダー外で呼ぶ（setState 更新関数内の副作用を避ける）ため、マイクロタスクで実行する。
      if (cur?.onClose) queueMicrotask(cur.onClose);
      return null;
    });
  }, []);

  const showConfirm = React.useCallback<ShowConfirm>((message, options) => {
    return new Promise<boolean>((resolve) => {
      setConfirmItem({ message, variant: options?.variant ?? "info", ...options, resolve });
    });
  }, []);

  const settleConfirm = React.useCallback((ok: boolean) => {
    setConfirmItem((cur) => {
      if (cur) queueMicrotask(() => cur.resolve(ok));
      return null;
    });
  }, []);

  const showPrompt = React.useCallback<ShowPrompt>((message, options) => {
    return new Promise<string | null>((resolve) => {
      setPromptItem({ message, variant: options?.variant ?? "info", ...options, resolve });
    });
  }, []);

  const settlePrompt = React.useCallback((value: string | null) => {
    setPromptItem((cur) => {
      if (cur) queueMicrotask(() => cur.resolve(value));
      return null;
    });
  }, []);

  return (
    <AlertContext.Provider value={showAlert}>
      <ConfirmContext.Provider value={showConfirm}>
        <PromptContext.Provider value={showPrompt}>
          {children}
          {item && <AlertModal item={item} onClose={closeAlert} />}
          {confirmItem && (
            <ConfirmModal item={confirmItem} onConfirm={() => settleConfirm(true)} onCancel={() => settleConfirm(false)} />
          )}
          {promptItem && (
            <PromptModal item={promptItem} onConfirm={(v) => settlePrompt(v)} onCancel={() => settlePrompt(null)} />
          )}
        </PromptContext.Provider>
      </ConfirmContext.Provider>
    </AlertContext.Provider>
  );
}

// モーダル背面の共通ラッパー（背景クリックで閉じる / Esc 監視 / 初期フォーカス）。
function ModalShell({ onDismiss, autoFocusRef, children }: { onDismiss: () => void; autoFocusRef: React.RefObject<HTMLButtonElement | null>; children: React.ReactNode }) {
  React.useEffect(() => {
    autoFocusRef.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onDismiss(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onDismiss, autoFocusRef]);
  return (
    <div
      role="alertdialog"
      aria-modal="true"
      className="fixed inset-0 z-120 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm"
      onClick={onDismiss}
    >
      {/* w-full max-w-sm: 狭い画面でもカード幅を画面幅基準で確定させる（内容依存で溢れないように） */}
      <div className="w-full max-w-sm" onClick={(e) => e.stopPropagation()}>{children}</div>
    </div>
  );
}

function AlertModal({ item, onClose }: { item: AlertItem; onClose: () => void }) {
  const { Icon, color, border, btn } = ALERT_VARIANT[item.variant ?? "info"];
  const btnRef = React.useRef<HTMLButtonElement>(null);
  return (
    <ModalShell onDismiss={onClose} autoFocusRef={btnRef}>
      <div className={`w-full max-w-sm max-h-[90dvh] overflow-y-auto bg-slate-800 border ${border} rounded-2xl shadow-2xl shadow-black/40 p-6 text-center`}>
        <button type="button" onClick={onClose} aria-label="閉じる" className="ml-auto -mt-2 -mr-2 mb-1 block text-slate-400 hover:text-white">
          <XMarkIcon className="w-5 h-5" aria-hidden="true" />
        </button>
        <Icon className={`w-10 h-10 mx-auto ${color}`} aria-hidden="true" />
        {item.title && <h2 className="text-lg font-extrabold mt-3 text-white wrap-break-word">{item.title}</h2>}
        <div className={`text-sm text-slate-300 whitespace-pre-line wrap-break-word ${item.title ? "mt-2" : "mt-3"}`}>{item.message}</div>
        <button ref={btnRef} type="button" onClick={onClose} className={`mt-6 w-full ${btn} text-white py-3 rounded-xl font-bold transition-colors active:scale-[0.98]`}>
          {item.confirmLabel ?? "OK"}
        </button>
      </div>
    </ModalShell>
  );
}

// 確認＋一行入力。Enter で確定、Esc/背景クリックでキャンセル。
function PromptModal({ item, onConfirm, onCancel }: { item: PromptItem; onConfirm: (value: string) => void; onCancel: () => void }) {
  const { Icon, color, border, btn } = CONFIRM_VARIANT[item.variant ?? "info"];
  const btnRef = React.useRef<HTMLButtonElement>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const [value, setValue] = React.useState("");
  React.useEffect(() => { inputRef.current?.focus(); }, []);
  const disabled = item.required === true && value.trim() === "";
  const submit = () => { if (!disabled) onConfirm(value.trim()); };
  return (
    <ModalShell onDismiss={onCancel} autoFocusRef={btnRef}>
      <div className={`w-full max-w-sm max-h-[90dvh] overflow-y-auto bg-slate-800 border ${border} rounded-2xl shadow-2xl shadow-black/40 p-6 text-center`}>
        <Icon className={`w-10 h-10 mx-auto ${color}`} aria-hidden="true" />
        {item.title && <h2 className="text-lg font-extrabold mt-3 text-white wrap-break-word">{item.title}</h2>}
        <div className={`text-sm text-slate-300 whitespace-pre-line wrap-break-word ${item.title ? "mt-2" : "mt-3"}`}>{item.message}</div>
        <input
          ref={inputRef}
          type="text"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); submit(); } }}
          placeholder={item.placeholder}
          className="mt-4 w-full bg-slate-900 border border-slate-600 rounded-lg px-3 py-2 text-sm text-white placeholder-slate-600 focus:outline-none focus:ring-2 focus:ring-indigo-500"
        />
        <div className="flex gap-3 mt-5">
          <button type="button" onClick={onCancel} className="flex-1 bg-slate-700 hover:bg-slate-600 text-white py-3 rounded-xl font-bold transition-colors active:scale-[0.98]">
            {item.cancelLabel ?? "キャンセル"}
          </button>
          <button
            ref={btnRef}
            type="button"
            onClick={submit}
            disabled={disabled}
            className={`flex-1 ${btn} text-white py-3 rounded-xl font-bold transition-colors active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed`}
          >
            {item.confirmLabel ?? "OK"}
          </button>
        </div>
      </div>
    </ModalShell>
  );
}

function ConfirmModal({ item, onConfirm, onCancel }: { item: ConfirmItem; onConfirm: () => void; onCancel: () => void }) {
  const { Icon, color, border, btn } = CONFIRM_VARIANT[item.variant ?? "info"];
  const btnRef = React.useRef<HTMLButtonElement>(null);
  return (
    <ModalShell onDismiss={onCancel} autoFocusRef={btnRef}>
      <div className={`w-full max-w-sm max-h-[90dvh] overflow-y-auto bg-slate-800 border ${border} rounded-2xl shadow-2xl shadow-black/40 p-6 text-center`}>
        <Icon className={`w-10 h-10 mx-auto ${color}`} aria-hidden="true" />
        {item.title && <h2 className="text-lg font-extrabold mt-3 text-white wrap-break-word">{item.title}</h2>}
        <div className={`text-sm text-slate-300 whitespace-pre-line wrap-break-word ${item.title ? "mt-2" : "mt-3"}`}>{item.message}</div>
        <div className="flex gap-3 mt-6">
          <button type="button" onClick={onCancel} className="flex-1 bg-slate-700 hover:bg-slate-600 text-white py-3 rounded-xl font-bold transition-colors active:scale-[0.98]">
            {item.cancelLabel ?? "キャンセル"}
          </button>
          <button ref={btnRef} type="button" onClick={onConfirm} className={`flex-1 ${btn} text-white py-3 rounded-xl font-bold transition-colors active:scale-[0.98]`}>
            {item.confirmLabel ?? "OK"}
          </button>
        </div>
      </div>
    </ModalShell>
  );
}
