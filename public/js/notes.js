// Updated frontend logic for the My Lishijie notes page.
//
// This implementation works with the v2 /api/tasks endpoint which returns
// an object shaped like { dates: [ { date: 'YYYY-MM-DD', items: [...] }, ... ] }.
// Each item has a type field ("global" or "task").  Tasks include a status
// (image_pending, text_pending, completed, image_error, text_error) and the
// associated text/image.  Global notes behave like completed tasks and are
// rendered first in their respective date section.  For pending tasks a
// placeholder bar is shown.  For error tasks a failure bar is shown.  The
// flip state of completed items is tracked per-id and persists through the
// session.  If a 401 response is returned by the backend (login required)
// the page automatically redirects to login.html.

window.addEventListener('DOMContentLoaded', () => {
  const notesContainer = document.getElementById('notes-container');
  const noteModal = document.getElementById('note-modal');
  const noteModalClose = document.getElementById('note-modal-close');
  const paperCard = document.getElementById('paper-card');
  const paperFrontText = document.getElementById('paper-front-text');
  const paperBackImage = document.getElementById('paper-back-image');
  const btnFlip = document.getElementById('btn-flip');

  // Track face state per note id (true = front, false = back)
  const noteFaceState = new Map();
  let currentNote = null;

  function loadTasks() {
    fetch('/api/tasks')
      .then((res) => {
        if (res.status === 401) {
          // Not authenticated; redirect to login page
          location.href = 'login.html';
          return null;
        }
        return res.json();
      })
      .then((data) => {
        if (!data) return;
        const dates = data.dates || [];
        renderDates(dates);
      })
      .catch((err) => {
        console.error('Failed to load tasks', err);
      });
  }

  function renderDates(dates) {
    notesContainer.innerHTML = '';
    dates.forEach(({ date: dateStr, items }) => {
      const daySection = document.createElement('section');
      daySection.className = 'notes-day';
      const h2 = document.createElement('h2');
      h2.className = 'notes-date';
      // Format YYYY-MM-DD to M月D日
      const parts = dateStr.split('-');
      const month = parseInt(parts[1], 10);
      const day = parseInt(parts[2], 10);
      h2.textContent = `${month}月${day}日`;
      daySection.appendChild(h2);

      const body = document.createElement('div');
      body.className = 'notes-day-body';

      // Determine categories within items
      const completed = [];
      let hasPending = false;
      let hasError = false;
      (items || []).forEach((item) => {
        if (item.type === 'global') {
          // Global notes behave like completed tasks; ensure an id for state
          if (!item.id) {
            item.id = `global-${Math.random().toString(36).slice(2)}`;
          }
          // Default to showing front side
          if (!noteFaceState.has(item.id)) noteFaceState.set(item.id, true);
          completed.push(item);
        } else if (item.type === 'task') {
          if (item.status === 'completed') {
            if (!noteFaceState.has(item.id)) noteFaceState.set(item.id, true);
            completed.push(item);
          } else if (item.status === 'image_pending' || item.status === 'text_pending') {
            hasPending = true;
          } else if (item.status === 'image_error' || item.status === 'text_error') {
            hasError = true;
          }
        }
      });

      if (completed.length === 0) {
        // No completed items for this date
        if (hasPending) {
          const bar = document.createElement('div');
          bar.className = 'notes-pending-bar';
          bar.textContent = '小纸条接收中…';
          body.appendChild(bar);
        } else if (hasError) {
          const bar = document.createElement('div');
          bar.className = 'notes-error-bar';
          bar.textContent = '小纸条制作失败';
          body.appendChild(bar);
        }
      } else {
        // Render each completed item
        completed.forEach((task) => {
          const itemEl = document.createElement('article');
          itemEl.className = 'note-item';
          itemEl.dataset.id = task.id;
          // Paper thumbnail
          const thumb = document.createElement('div');
          thumb.className = 'note-paper-thumb';
          // Determine side from state
          if (!noteFaceState.get(task.id)) {
            thumb.classList.add('is-back');
          }
          const inner = document.createElement('div');
          inner.className = 'paper-inner';
          const front = document.createElement('div');
          front.className = 'paper-face paper-front';
          // Show up to two lines of text for the thumbnail
          front.textContent = task.text || '';
          const back = document.createElement('div');
          back.className = 'paper-face paper-back';
          const img = document.createElement('img');
          img.src = task.image || '';
          img.alt = '小纸条图片';
          back.appendChild(img);
          inner.appendChild(front);
          inner.appendChild(back);
          thumb.appendChild(inner);
          // Outer preview text
          const outerText = document.createElement('div');
          outerText.className = 'note-outer-text';
          outerText.textContent = task.text || '';
          // Click to open modal
          itemEl.appendChild(thumb);
          itemEl.appendChild(outerText);
          itemEl.addEventListener('click', () => {
            openNoteModal(task);
          });
          body.appendChild(itemEl);
        });
      }
      daySection.appendChild(body);
      notesContainer.appendChild(daySection);
    });
  }

  function openNoteModal(item) {
    currentNote = item;
    paperFrontText.textContent = item.text || '';
    paperBackImage.src = item.image || '';
    const isFront = noteFaceState.get(item.id);
    paperCard.classList.toggle('flipped', !isFront);
    noteModal.classList.add('show');
  }

  function closeNoteModal() {
    noteModal.classList.remove('show');
    currentNote = null;
  }

  // Close modal when clicking outside or on X
  noteModal.addEventListener('click', (e) => {
    if (e.target === noteModal) closeNoteModal();
  });
  if (noteModalClose) {
    noteModalClose.addEventListener('click', closeNoteModal);
  }

  // Flip button toggles card and updates state and thumbnail
  if (btnFlip) {
    btnFlip.addEventListener('click', () => {
      if (!currentNote) return;
      const now = noteFaceState.get(currentNote.id);
      const next = !now;
      noteFaceState.set(currentNote.id, next);
      paperCard.classList.toggle('flipped', !next);
      // Update thumbnail
      const thumb = document.querySelector(
        `.note-item[data-id="${currentNote.id}"] .note-paper-thumb`
      );
      if (thumb) {
        thumb.classList.toggle('is-back', !next);
      }
    });
  }

  loadTasks();
});