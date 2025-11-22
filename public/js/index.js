// Frontend logic for the My Lishijie home page.  This script
// dynamically loads the homepage configuration (head image and sample
// images), implements the upload modal for submitting daily tasks and
// attaches click handlers for previewing the example images.

window.addEventListener('DOMContentLoaded', () => {
  const heroBg = document.getElementById('hero-bg');
  const galleryGrid = document.getElementById('gallery-grid');

  // Fetch the configuration from the backend.  Once loaded we
  // populate the hero background and gallery thumbnails.
  function loadConfig() {
    fetch('/api/config')
      .then((res) => res.json())
      .then((config) => {
        if (config.head_image) {
          heroBg.style.backgroundImage = `url(${config.head_image})`;
        }
        // Clear the gallery and repopulate
        galleryGrid.innerHTML = '';
        if (config.sample_images && config.sample_images.length) {
          config.sample_images.forEach((src) => {
            const item = document.createElement('div');
            item.className = 'gallery-item';
            const img = document.createElement('img');
            img.src = src;
            img.alt = '示意图';
            item.appendChild(img);
            galleryGrid.appendChild(item);
          });
        }
      })
      .catch((err) => {
        console.error('Failed to load config', err);
      });
  }

  loadConfig();

  // Preview modal logic.  Use event delegation on the gallery grid
  // so newly added elements are also handled.
  const previewModal = document.getElementById('preview-modal');
  const previewImage = document.getElementById('preview-image');
  const previewClose = document.getElementById('preview-close');
  galleryGrid.addEventListener('click', (e) => {
    const card = e.target.closest('.gallery-item');
    if (!card) return;
    const img = card.querySelector('img');
    if (!img) return;
    previewImage.src = img.src;
    previewModal.classList.add('show');
  });
  if (previewClose) {
    previewClose.addEventListener('click', () => {
      previewModal.classList.remove('show');
    });
  }
  previewModal.addEventListener('click', (e) => {
    if (e.target === previewModal) previewModal.classList.remove('show');
  });

  // Upload modal logic.  We maintain an array of selected files
  // outside of the DOM because the <input> value resets after each
  // selection.  The upload modal is reused each day so we need to
  // clear previous selections when the modal closes.
  const btnReceive = document.getElementById('btn-receive');
  const uploadModal = document.getElementById('upload-modal');
  const btnCancel = document.getElementById('btn-cancel');
  const btnSend = document.getElementById('btn-send');
  const fileInput = document.getElementById('file-input');
  const uploadList = document.getElementById('upload-list');
  let selectedFiles = [];

  function resetUploadModal() {
    selectedFiles = [];
    // Remove all preview thumbnails except the slot
    const thumbs = uploadList.querySelectorAll('.upload-thumb');
    thumbs.forEach((t) => t.remove());
  }

  if (btnReceive) {
    btnReceive.addEventListener('click', () => {
      resetUploadModal();
      uploadModal.classList.add('show');
    });
  }
  if (btnCancel) {
    btnCancel.addEventListener('click', () => {
      uploadModal.classList.remove('show');
    });
  }

  // Click slot to trigger file input
  uploadList.addEventListener('click', (e) => {
    if (e.target.closest('.upload-slot')) {
      fileInput.click();
    }
  });

  // When files selected, read them and show thumbnails
  fileInput.addEventListener('change', () => {
    const files = Array.from(fileInput.files || []);
    const canAdd = Math.max(0, 8 - selectedFiles.length);
    const slice = files.slice(0, canAdd);
    slice.forEach((file) => {
      selectedFiles.push(file);
      const reader = new FileReader();
      reader.onload = (ev) => {
        const thumb = document.createElement('div');
        thumb.className = 'upload-thumb';
        thumb.innerHTML = `
          <img src="${ev.target.result}" alt="" />
          <button class="upload-remove">×</button>
        `;
        uploadList.insertBefore(thumb, uploadList.querySelector('.upload-slot'));
      };
      reader.readAsDataURL(file);
    });
    // Reset file input to allow selecting the same file again
    fileInput.value = '';
  });

  // Remove a selected file when X is clicked
  uploadList.addEventListener('click', (e) => {
    if (e.target.classList.contains('upload-remove')) {
      const thumb = e.target.closest('.upload-thumb');
      if (!thumb) return;
      // Find index of thumb among thumbnails
      const thumbs = Array.from(uploadList.querySelectorAll('.upload-thumb'));
      const index = thumbs.indexOf(thumb);
      if (index !== -1) {
        selectedFiles.splice(index, 1);
      }
      thumb.remove();
    }
  });

  // Send selected images to the server to create a new task
  if (btnSend) {
    btnSend.addEventListener('click', () => {
      if (!selectedFiles.length) {
        alert('请选择图片');
        return;
      }
      const formData = new FormData();
      selectedFiles.forEach((file) => {
        formData.append('images', file);
      });
      fetch('/api/tasks', {
        method: 'POST',
        body: formData,
      })
        .then((res) => {
          if (!res.ok) throw new Error('上传失败');
          return res.json();
        })
        .then(() => {
          alert('上传成功！');
          uploadModal.classList.remove('show');
          resetUploadModal();
        })
        .catch((err) => {
          console.error(err);
          alert('上传失败');
        });
    });
  }
});