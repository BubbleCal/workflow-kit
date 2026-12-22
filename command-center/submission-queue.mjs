import {createHash} from 'node:crypto';

export function requestFingerprint(selections) {
  return createHash('sha256').update(JSON.stringify(selections)).digest('hex');
}

export function queueBinding(p, keyId) {
  return JSON.stringify([p.id, p.project_id, p.hub_thread_id, p.environment_id,
    p.remote_environment_id, p.host, p.ssh_host, p.instance_dir, keyId]);
}

// One FIFO per project. SQLite is authoritative, including across restarts.
// Only a never-started job can leave the queue. An ambiguous send is never retried.
export class SubmissionQueue {
  constructor({projectById, store, transport, signingKey, now}) {
    this.projects = projectById;
    this.store = store;
    this.transport = transport;
    this.signingKey = signingKey;
    this.now = now;
    this.running = new Map();
    this.stopping = false;
  }

  kick() {
    if (this.stopping) return;
    for (const {project_id: id} of this.store.queuedProjects()) {
      if (this.running.has(id)) continue;
      // Yield to the HTTP response before starting any transport work.
      const job = new Promise(resolve => setImmediate(resolve))
        .then(() => this.drain(id))
        .catch(() => console.error('Command Center submission queue paused for', id))
        .finally(() => this.running.delete(id));
      this.running.set(id, job);
    }
  }

  idle() {
    return Promise.allSettled(this.running.values());
  }

  async drain(id) {
    const project = this.projects.get(id);
    while (!this.stopping) {
      const row = this.store.nextSubmission(id);
      if (!row) return;
      const sub = row.submission_id;
      let envelope;
      try { envelope = JSON.parse(row.signed_envelope_json); } catch {}
      const payload = envelope?.payload;
      let failure;
      if (!project || !project.hub_thread_id || !project.project_id ||
          row.queue_binding !== queueBinding(project, this.signingKey?.key_id) ||
          payload?.submission_id !== sub || payload.project_id !== project.project_id ||
          payload.hub_thread_id !== project.hub_thread_id || payload.key_id !== this.signingKey?.key_id) {
        failure = 'queue_binding_changed';
      } else if (!(Date.parse(payload.expires_at) > this.now())) {
        failure = 'queue_expired';
      } else {
        try {
          if (!this.transport?.isConfigured(project)) failure = 'transport_not_configured';
        } catch { failure = 'transport_not_configured'; }
      }
      if (failure) {
        this.store.markSubmissionFailedBeforeSend(sub, failure);
        continue;
      }
      if (!this.store.markSubmissionSending(sub)) continue;
      try {
        const receipt = await this.transport.sendWebBatch(project, envelope);
        if (receipt?.threadId && receipt.threadId !== project.hub_thread_id) throw Error('delivery_mismatch');
        this.store.markSubmissionDispatched(sub, receipt);
      } catch (err) {
        if (err?.code === 'transport_not_configured') {
          this.store.markSubmissionFailedBeforeSend(sub, err.code);
        } else {
          this.store.markSubmissionUnknown(sub, 'dispatch_outcome_unknown');
        }
      }
    }
  }
}
