export const preloadLimit = 2;

export function nextUnreadStories(editions, current, isRead) {
  const selectedEdition = current ? editions.findIndex(({ date }) => date === current.date) : -1;
  const selectedRow = selectedEdition < 0 ? -1
    : editions[selectedEdition].stories?.findIndex(({ id }) => id === current.story.id) ?? -1;
  const ids = new Set();
  for (let index = selectedRow < 0 ? 0 : selectedEdition; index < editions.length; index++) {
    const { stories } = editions[index];
    // Wait for this edition so a faster, lower-ranked response cannot move the window.
    if (!stories) break;
    const start = index === selectedEdition ? selectedRow + 1 : 0;
    for (const { id } of stories.slice(start)) {
      if (id === current?.story.id || isRead(id)) continue;
      ids.add(id);
      if (ids.size === preloadLimit) return [...ids];
    }
  }
  return [...ids];
}

export class StoryPreloader {
  constructor(request) {
    this.request = request;
    this.window = [];
    this.pending = [];
    this.running = false;
  }

  setWindow(ids) {
    if (ids.length === this.window.length && ids.every((id, index) => id === this.window[index])) return;
    this.window = ids;
    this.pending = ids;
    this.schedule(0);
  }

  schedule(delay) {
    clearTimeout(this.timer);
    if (!this.running && this.pending.length) this.timer = setTimeout(() => this.submit(), delay);
  }

  async submit() {
    const requestedWindow = this.window;
    this.running = true;
    let delay = 2_000;
    try {
      const { deferred } = await this.request(this.pending);
      if (this.window === requestedWindow) this.pending = deferred;
    } catch {
      // Retry transport errors less often. Generation failures have a manual retry in Reader.
      delay = 30_000;
    } finally {
      this.running = false;
      this.schedule(this.window === requestedWindow ? delay : 0);
    }
  }
}
