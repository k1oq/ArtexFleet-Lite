import React, { useState } from 'react';
import { Check, Copy } from 'lucide-react';

interface CopyButtonProps {
  text: string;
  label?: string;
  copiedLabel?: string;
  className?: string;
}

export const CopyButton: React.FC<CopyButtonProps> = ({
  text,
  label = '复制',
  copiedLabel = '已复制',
  className = '',
}) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    let ok = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok && typeof document !== 'undefined') {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '-9999px';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch {
        ok = false;
      }
    }
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      disabled={!text}
      aria-live="polite"
      className={`apple-btn-secondary inline-flex items-center justify-center gap-1 h-7 px-2.5 text-[12px] font-medium whitespace-nowrap shrink-0 ${
        copied ? 'text-success' : 'text-ink-secondary'
      } focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/35 ${className}`}
    >
      {copied ? <Check className="w-3.5 h-3.5 shrink-0" strokeWidth={2.6} /> : <Copy className="w-3.5 h-3.5 shrink-0" />}
      <span>{copied ? copiedLabel : label}</span>
    </button>
  );
};
