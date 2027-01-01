import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from './api.ts';
import { formatTime } from './format.ts';
import type { Notice } from './types.ts';
import { Empty, ErrorNote, Loading } from './ui.tsx';

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export function NoticesPage() {
  const [notices, setNotices] = useState<Notice[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const [editing, setEditing] = useState<{ id: string; title: string; body: string } | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setNotices(await api.notices());
      setLoadError(null);
    } catch (error) {
      setLoadError(messageOf(error, 'Could not load notices.'));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function createNotice(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creating) return;
    setCreating(true);
    setCreateError(null);
    try {
      await api.createNotice({ title, body });
      setTitle('');
      setBody('');
      await load();
    } catch (error) {
      setCreateError(messageOf(error, 'Could not add the notice.'));
    } finally {
      setCreating(false);
    }
  }

  function startEdit(notice: Notice) {
    setConfirmId(null);
    setActionError(null);
    setEditError(null);
    setEditing({ id: notice.id, title: notice.title, body: notice.body });
  }

  async function saveEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing || savingEdit) return;
    setSavingEdit(true);
    setEditError(null);
    try {
      await api.updateNotice(editing.id, { title: editing.title, body: editing.body });
      setEditing(null);
      await load();
    } catch (error) {
      setEditError(messageOf(error, 'Could not save the notice.'));
    } finally {
      setSavingEdit(false);
    }
  }

  async function removeNotice(id: string) {
    setRemovingId(id);
    setActionError(null);
    try {
      await api.deleteNotice(id);
      setConfirmId(null);
      await load();
    } catch (error) {
      setActionError(messageOf(error, 'Could not remove the notice.'));
    } finally {
      setRemovingId(null);
    }
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Notices</h1>
          <p className="page-sub">Notices shown to your bank's officers. Only your own bank's notices are listed.</p>
        </div>
      </div>

      <section className="panel" aria-labelledby="notice-add-heading">
        <h2 id="notice-add-heading">Add a notice</h2>
        {createError && (
          <p className="form-error" role="alert">
            {createError}
          </p>
        )}
        <form onSubmit={createNotice}>
          <div className="field">
            <label htmlFor="notice-title">Title</label>
            <input
              id="notice-title"
              type="text"
              required
              maxLength={200}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="notice-body">Notice</label>
            <textarea
              id="notice-body"
              required
              rows={4}
              maxLength={5000}
              value={body}
              onChange={(event) => setBody(event.target.value)}
            />
          </div>
          <button type="submit" className="btn btn-primary" disabled={creating}>
            {creating ? 'Adding…' : 'Add notice'}
          </button>
        </form>
      </section>

      <section aria-labelledby="notice-list-heading">
        <h2 id="notice-list-heading">Your bank's notices</h2>
        {actionError && (
          <p className="form-error" role="alert">
            {actionError}
          </p>
        )}
        {notices === null && !loadError && <Loading label="Loading notices…" />}
        {loadError && notices === null && <ErrorNote message={loadError} onRetry={() => void load()} />}
        {loadError && notices !== null && (
          <p className="banner banner-warn" role="status">
            Could not refresh: {loadError}
          </p>
        )}
        {notices !== null && notices.length === 0 && <Empty>No notices yet. Add the first notice for your bank.</Empty>}
        {notices !== null && notices.length > 0 && (
          <ul className="notice-list">
            {notices.map((notice) => (
              <li key={notice.id} className="notice">
                {editing && editing.id === notice.id ? (
                  <form onSubmit={saveEdit} aria-label={`Edit notice ${notice.title}`}>
                    {editError && (
                      <p className="form-error" role="alert">
                        {editError}
                      </p>
                    )}
                    <div className="field">
                      <label htmlFor="notice-edit-title">Title</label>
                      <input
                        id="notice-edit-title"
                        type="text"
                        required
                        maxLength={200}
                        value={editing.title}
                        onChange={(event) => setEditing({ ...editing, title: event.target.value })}
                      />
                    </div>
                    <div className="field">
                      <label htmlFor="notice-edit-body">Notice</label>
                      <textarea
                        id="notice-edit-body"
                        required
                        rows={4}
                        maxLength={5000}
                        value={editing.body}
                        onChange={(event) => setEditing({ ...editing, body: event.target.value })}
                      />
                    </div>
                    <div className="button-row">
                      <button type="submit" className="btn btn-primary" disabled={savingEdit}>
                        {savingEdit ? 'Saving…' : 'Save changes'}
                      </button>
                      <button type="button" className="btn" onClick={() => setEditing(null)} disabled={savingEdit}>
                        Cancel
                      </button>
                    </div>
                  </form>
                ) : (
                  <>
                    <h3 className="notice-title">{notice.title}</h3>
                    <p className="notice-body">{notice.body}</p>
                    <p className="muted small">
                      Updated {formatTime(notice.updatedAt)} (Dhaka)
                      {notice.updatedByName ? ` by ${notice.updatedByName}` : ''}
                    </p>
                    {confirmId === notice.id ? (
                      <div className="confirm-box" role="group" aria-label={`Confirm removing ${notice.title}`}>
                        <p>Remove this notice? This cannot be undone.</p>
                        <div className="button-row">
                          <button
                            type="button"
                            className="btn btn-danger"
                            onClick={() => void removeNotice(notice.id)}
                            disabled={removingId === notice.id}
                          >
                            {removingId === notice.id ? 'Removing…' : 'Confirm remove'}
                          </button>
                          <button
                            type="button"
                            className="btn"
                            onClick={() => setConfirmId(null)}
                            disabled={removingId === notice.id}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="button-row">
                        <button type="button" className="btn" onClick={() => startEdit(notice)}>
                          Edit
                        </button>
                        <button
                          type="button"
                          className="btn btn-quiet-danger"
                          onClick={() => {
                            setActionError(null);
                            setEditing(null);
                            setConfirmId(notice.id);
                          }}
                        >
                          Remove
                        </button>
                      </div>
                    )}
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
