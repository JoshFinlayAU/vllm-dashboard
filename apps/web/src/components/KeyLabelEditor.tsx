import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { KeyLabelResponse } from '@vllm-dashboard/shared';
import { useState, type FormEvent } from 'react';
import { apiSend } from '../api.js';
import { shortKey } from '../format.js';

export function KeyLabelEditor({ keyHash, label }: { keyHash: string; label: string | null }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(label ?? '');
  const save = useMutation({
    mutationFn: () =>
      apiSend<KeyLabelResponse>('PUT', `/api/keys/${keyHash}/label`, { label: draft }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['usage'] }),
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    save.mutate();
  };
  return (
    <form className="key-label" onSubmit={onSubmit}>
      <input
        aria-label={`Label for key ${shortKey(keyHash)}`}
        maxLength={100}
        placeholder="Add a label"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
      <button
        type="submit"
        className="button-quiet"
        disabled={save.isPending || draft === (label ?? '')}
      >
        Save
      </button>
      {save.isError && (
        <span role="alert" className="key-label-error">
          Not saved
        </span>
      )}
    </form>
  );
}
