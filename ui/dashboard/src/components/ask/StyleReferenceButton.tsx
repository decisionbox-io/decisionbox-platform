'use client';

/**
 * "Use as style reference" — teaches one Ask conversation the look of a
 * document the customer already uses, so the reports it produces resemble it.
 *
 * This is a deliberately separate action from uploading a knowledge source. A
 * style reference is read for its colours, fonts and formatting and then
 * discarded; it is never indexed, and nothing in it can be quoted back as an
 * answer. Keeping the two actions apart is what makes that distinction
 * obvious to the person doing the uploading.
 */

import { useRef, useState } from 'react';
import { ActionIcon, Tooltip } from '@mantine/core';
import { IconPalette } from '@tabler/icons-react';
import { reportsApi } from '@/lib/reports-api';

/**
 * What the server will take (`styleReferenceExtensions`). Exported because
 * the business view's composer offers the same upload in the mobile client's
 * shape, and one list is the only way the two cannot disagree.
 */
export const STYLE_REFERENCE_ACCEPT = '.pptx,.docx,.xlsx,.pdf';

/**
 * Uploads [file] as this conversation's style reference and says what
 * happened, in a sentence meant for the person who chose it. Shared by both
 * composers, so the rules about approximation and substitution notes are
 * written once.
 */
export async function uploadStyleReference(
  projectId: string,
  sessionId: string,
  file: File,
): Promise<{ message: string; ok: boolean }> {
  try {
    const result = await reportsApi.uploadStyleReference(projectId, sessionId, file);
    const notes = result.substitutions ?? [];
    let message = `Reports in this conversation will now follow the look of ${file.name}.`;
    if (result.approximated) {
      message += ' The styling was approximated — see the notes.';
    }
    if (notes.length > 0) {
      message += ` ${notes.join(' ')}`;
    }
    return { message, ok: true };
  } catch (err) {
    return { message: err instanceof Error ? err.message : String(err), ok: false };
  }
}

export interface StyleReferenceButtonProps {
  projectId: string;
  sessionId: string;
  /** Called with a short sentence to show the user once the upload resolves. */
  onResult: (message: string, ok: boolean) => void;
}

export default function StyleReferenceButton({
  projectId,
  sessionId,
  onResult,
}: StyleReferenceButtonProps): React.JSX.Element {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  const upload = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    const { message, ok } = await uploadStyleReference(projectId, sessionId, file);
    onResult(message, ok);
    setBusy(false);
    // Clear the input so selecting the same file again still fires a change.
    if (input.current) input.current.value = '';
  };

  return (
    <>
      <input
        ref={input}
        type="file"
        accept={STYLE_REFERENCE_ACCEPT}
        style={{ display: 'none' }}
        onChange={(e) => void upload(e.currentTarget.files?.[0])}
      />
      <Tooltip label="Use a document as a style reference for reports" withinPortal>
        <ActionIcon
          size="lg"
          variant="subtle"
          color="gray"
          loading={busy}
          aria-label="Use as style reference"
          onClick={() => input.current?.click()}
          style={{ height: 42, width: 42 }}
        >
          <IconPalette size={18} />
        </ActionIcon>
      </Tooltip>
    </>
  );
}
