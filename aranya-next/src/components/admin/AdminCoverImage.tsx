"use client";

import * as React from "react";
import Image from "next/image";
import { AIcon } from "./AdminPrimitives";
import { uploadCoverImage, removeCoverImage, type CoverKind } from "@/lib/api/admin";

// Cover photo for a journal post or recipe (pre-production audit #52). This is
// the editor's existing 150px accent "Cover image" block; an uploaded photo
// fills it. Uploads and removals apply straight away (they are addressed to the
// saved record), so a record must be saved once before it can take a photo.
export function AdminCoverImage({ kind, id, accent, imageUrl, onChange }: {
  kind: CoverKind;
  id?: string;
  accent: string;
  imageUrl: string | null;
  onChange: (imageUrl: string | null) => void;
}) {
  const [busy, setBusy] = React.useState<"upload" | "remove" | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  // Demo and offline-only rows have no backend record to attach a file to.
  const canEdit = Boolean(id) && !id!.startsWith("demo-") && !id!.startsWith("local-");

  const upload = async (file: File) => {
    if (!canEdit) return;
    setError(null);
    setBusy("upload");
    try {
      const { imageUrl: url } = await uploadCoverImage(kind, id!, file);
      onChange(url);
    } catch (uploadError) {
      setError(uploadError instanceof Error ? uploadError.message : "The image upload failed. Please try again.");
    } finally { setBusy(null); }
  };

  const remove = async () => {
    if (!canEdit || !window.confirm("Remove the cover photo? It is taken off the site straight away.")) return;
    setError(null);
    setBusy("remove");
    try {
      await removeCoverImage(kind, id!);
      onChange(null);
    } catch (removeError) {
      setError(removeError instanceof Error ? removeError.message : "The cover photo could not be removed.");
    } finally { setBusy(null); }
  };

  return (
    <div>
      <div style={{ height: 150, borderRadius: 12, background: `linear-gradient(135deg, ${accent} 0%, ${accent}aa 100%)`, position: "relative", overflow: "hidden", display: "grid", placeItems: "center" }}>
        {imageUrl
          ? <Image src={imageUrl} alt="Cover photo preview" fill sizes="640px" style={{ objectFit: "cover" }} />
          : <div className="grain" style={{ position: "absolute", inset: 0 }} />}
        <span style={{ position: "absolute", left: 12, bottom: 10, fontSize: 9, letterSpacing: ".12em", textTransform: "uppercase", color: "rgba(255,255,255,.7)", fontWeight: 700, textShadow: imageUrl ? "0 1px 3px rgba(0,0,0,.45)" : undefined }}>Cover image</span>
        <div style={{ position: "absolute", right: 10, bottom: 10, display: "flex", gap: 8 }}>
          {imageUrl && canEdit && (
            <button type="button" className="ad-btn ad-btn-ghost ad-btn-sm" disabled={busy !== null} onClick={() => { void remove(); }}>
              <AIcon name="trash" size={14} stroke="var(--neg)" />{busy === "remove" ? "Removing…" : "Remove"}
            </button>
          )}
          <button
            type="button"
            className="ad-btn ad-btn-ghost ad-btn-sm"
            disabled={!canEdit || busy !== null}
            title={canEdit ? undefined : "Save first to add a cover photo"}
            style={{ cursor: canEdit ? "pointer" : "not-allowed", opacity: canEdit ? 1 : 0.6 }}
            onClick={() => fileInputRef.current?.click()}
          >
            <AIcon name="image" size={14} stroke="var(--ad-muted)" />{busy === "upload" ? "Uploading…" : imageUrl ? "Replace" : "Upload"}
          </button>
        </div>
        <input ref={fileInputRef} type="file" accept="image/jpeg,image/png,image/webp" style={{ display: "none" }} onChange={(e) => { const f = e.target.files?.[0]; if (f) { void upload(f); e.target.value = ""; } }} />
      </div>
      <div className="ad-hint" style={{ marginTop: 8 }}>
        {canEdit ? "JPG, PNG or WebP up to 5MB; a wide landscape photo works best. Changes apply straight away." : "Save first to add a cover photo."}
      </div>
      {error && <div role="alert" style={{ marginTop: 6, color: "var(--neg)", fontSize: 12.5 }}>{error}</div>}
    </div>
  );
}
