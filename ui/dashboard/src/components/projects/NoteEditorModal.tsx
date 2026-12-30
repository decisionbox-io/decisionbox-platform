'use client';

import { useEffect, useState } from 'react';
import {
  Alert, Button, Group, Modal, Stack, Switch, Text, Textarea, TextInput,
} from '@mantine/core';
import { IconAlertCircle } from '@tabler/icons-react';
import {
  CreateNoteRequest, MAX_NOTE_BODY_CHARS, Source, SOURCE_TYPE_NOTE,
  UpdateNoteRequest,
} from '@/lib/sources-api';

export interface NoteEditorModalProps {
  opened: boolean;
  onClose: () => void;
  // editing == null → create mode; editing != null → edit existing note.
  editing: Source | null;
  // pinnedNoteCount is the count of currently-pinned notes in this project,
  // used to disable the "Pin" switch when adding a new pinned note would
  // push past MAX_PINNED_NOTES_PER_PROJECT. Edit mode always allows
  // toggling its own pin off; toggling on respects the cap.
  pinnedNoteCount: number;
  pinnedCap: number;
  onCreate: (req: CreateNoteRequest) => Promise<void>;
  onUpdate: (sourceId: string, req: UpdateNoteRequest) => Promise<void>;
}

// NoteEditorModal renders the inline note editor used for both creating
// new notes and editing existing ones. Live-validates name + body
// against the server-side caps so a typo doesn't pay a round-trip.
export default function NoteEditorModal({
  opened, onClose, editing, pinnedNoteCount, pinnedCap, onCreate, onUpdate,
}: NoteEditorModalProps) {
  const isEdit = editing !== null && editing.type === SOURCE_TYPE_NOTE;

  const [name, setName] = useState('');
  const [body, setBody] = useState('');
  const [category, setCategory] = useState('');
  const [pinned, setPinned] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // Reset whenever the modal opens or the target note changes — without
  // this, "edit A → close → edit B" leaks A's content into B's form.
  useEffect(() => {
    if (!opened) return;
    setSubmitError(null);
    if (editing) {
      setName(editing.name);
      setBody(editing.body || '');
      setCategory(editing.category || '');
      setPinned(!!editing.pinned);
    } else {
      setName('');
      setBody('');
      setCategory('');
      setPinned(false);
    }
  }, [opened, editing]);

  const trimmedName = name.trim();
  const trimmedBody = body.trim();
  const charCount = [...body].length; // rune-count, matches the server cap

  const nameError = trimmedName === '' ? 'Name is required' : null;
  const bodyError = trimmedBody === '' ? 'Body is required'
    : charCount > MAX_NOTE_BODY_CHARS ? `Body exceeds the ${MAX_NOTE_BODY_CHARS}-character cap` : null;

  // Pin cap: turning a fresh note on or flipping an existing note from
  // unpinned → pinned must respect the cap. Keeping a note pinned in
  // edit mode is always fine (it's already counted).
  const wouldExceedPinnedCap =
    pinned
    && (!editing || !editing.pinned)
    && pinnedNoteCount >= pinnedCap;

  const canSubmit =
    !submitting
    && !nameError
    && !bodyError
    && !wouldExceedPinnedCap;

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      if (isEdit && editing) {
        const update: UpdateNoteRequest = {
          name: trimmedName,
          category,
          pinned,
        };
        // Send body only when it actually changed — otherwise we'd reset
        // the source to pending and force a re-embed for a metadata-only edit.
        if (body !== (editing.body || '')) {
          update.body = body;
        }
        await onUpdate(editing.id, update);
      } else {
        const req: CreateNoteRequest = {
          type: 'note',
          name: trimmedName,
          body,
          pinned: pinned || undefined,
          category: category || undefined,
        };
        await onCreate(req);
      }
      onClose();
    } catch (e) {
      setSubmitError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={isEdit ? 'Edit note' : 'Add note'}
      size="lg"
      centered
    >
      <Stack gap="md">
        {submitError && (
          <Alert color="red" icon={<IconAlertCircle />} title="Save failed">
            {submitError}
          </Alert>
        )}

        <TextInput
          label="Title"
          required
          placeholder="e.g. Deprecated tables"
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
          error={trimmedName !== '' || !opened ? null : nameError}
          autoFocus={!isEdit}
          data-testid="note-name-input"
        />

        <Textarea
          label="Note body"
          required
          placeholder="e.g. Use events_v2 instead of events_v1; events_v1 is deprecated."
          value={body}
          onChange={(e) => setBody(e.currentTarget.value)}
          autosize
          minRows={5}
          maxRows={20}
          error={trimmedBody !== '' && charCount <= MAX_NOTE_BODY_CHARS ? null : bodyError}
          data-testid="note-body-input"
          description={
            <Text size="xs" c={charCount > MAX_NOTE_BODY_CHARS ? 'red' : 'dimmed'}>
              {charCount.toLocaleString()} / {MAX_NOTE_BODY_CHARS.toLocaleString()} characters
            </Text>
          }
        />

        <TextInput
          label="Category (optional)"
          placeholder="e.g. schema, analysis, domain"
          value={category}
          onChange={(e) => setCategory(e.currentTarget.value)}
        />

        <Switch
          label="Pin this note"
          description="Pinned notes are always included in retrieval, regardless of similarity to the question."
          checked={pinned}
          onChange={(e) => setPinned(e.currentTarget.checked)}
          disabled={wouldExceedPinnedCap}
          data-testid="note-pinned-switch"
        />
        {wouldExceedPinnedCap && (
          <Alert color="yellow" icon={<IconAlertCircle />}>
            Project is at the pinned-notes cap of {pinnedCap}. Unpin another note first.
          </Alert>
        )}

        <Group justify="flex-end" mt="sm">
          <Button variant="default" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button
            onClick={handleSubmit}
            loading={submitting}
            disabled={!canSubmit}
            data-testid="note-save-button"
          >
            {isEdit ? 'Save' : 'Create note'}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
