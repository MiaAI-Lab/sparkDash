import { useEffect, useId, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import { useInertBackground } from "../../hooks/useInertBackground";
import { useOverlayClose } from "../../hooks/useOverlayClose";
import "../../styles/dialogs.css";
import { XIcon } from "../ui/icons";

export function KioskPanel({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const { t } = useTranslation("statistics");
  const titleId = useId();
  const trapRef = useFocusTrap(true);
  useInertBackground(true);
  const overlayClose = useOverlayClose(onClose);

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previousOverflow; };
  }, []);

  return createPortal(
    <div className="modal-overlay is-open kiosk-panel-overlay" {...overlayClose}>
      <div ref={trapRef} className="modal-sheet modal-sheet--wide kiosk-panel" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <header className="modal-sheet__header kiosk-panel__header">
          <h2 className="modal-sheet__title" id={titleId}>{title}</h2>
          <button type="button" className="modal-sheet__close kiosk-panel__close" onClick={onClose} aria-label={t("kiosk.closePanel")}>
            <XIcon />
          </button>
        </header>
        <div className="modal-sheet__body kiosk-panel__body">{children}</div>
      </div>
    </div>,
    document.body,
  );
}
