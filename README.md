# Library for LearnHarness

Read PDFs, EPUBs, and FB2 books in LearnHarness. Search a book, save highlights and notes, or select a passage or a page crop to discuss in a lesson. Library keeps your place and can read aloud using your system voices.

## Screenshots

![Library with a recently opened book, the inbox, and subject folders](docs/screenshots/library.png)

![Reader with a saved highlight and a language dropdown for local voices](docs/screenshots/reader.png)

## Install

1. Open **Settings → Community plugins** in LearnHarness and copy the plugins folder path.
2. Clone this repository into that folder as `my-library`. If you downloaded a ZIP, rename the extracted folder to `my-library`.
3. Check that the manifest is at `my-library/dist/manifest.json`. Turn on **Community plugins** if needed, click **Refresh**, and enable **Library**.
4. Open Library's settings and set **Library folder** to the folder containing your subject folders. For example, put a book at `Learning Library/History/Books/Example.epub` and choose `Learning Library`.

There is no build step. When updating, replace `dist/`, keep `data/`, and restart LearnHarness. Tested with LearnHarness 0.8.0 on Windows.

## Use it

- Library can create Markdown copies in each subject's `Text/` folder. These copies let LearnHarness read the text in a lesson. Image-only PDFs can be viewed and cropped in the reader.
- Use **Listen** to read aloud. The optional English Kokoro and Russian Silero voices require Python 3.10 or later and a model download. You can also configure an OpenAI-compatible speech service.
- Use **Make flashcards** on your saved highlights with LearnHarness's Flashcards plugin enabled.

## Requirements

The ZIP is ready to install in LearnHarness. Reading, search, highlights, and notes need no separate runtime, model download, or API key. The plugin bundles PDF.js 6.3.289 for PDF rendering and text extraction, and includes its own EPUB and FB2 parser. Read-aloud can use voices already available on your system.

When you use a passage in a lesson or generate flashcards, LearnHarness uses its configured model.

## Read aloud

Open a book and choose **Listen → Voices**. You can pick a system voice right away. For local voices, open **Add a language…**, choose **English (Kokoro)** or **Russian (Silero)**, and click **Install voices**. Library downloads the files for the selected language into `my-library/data/tts/models/`. Local voices require Python 3.10 or later.

- English uses `kokoro-v1.0.int8.onnx` and `voices-v1.0.bin`. **Enable GPU (CUDA)** also downloads `kokoro-v1.0.fp16-gpu.onnx`. [Kokoro model files on GitHub](https://github.com/thewh1teagle/kokoro-onnx/releases/tag/model-files-v1.0)
- Russian uses Silero v4 with PyTorch. [Download `v4_ru.pt` from Silero](https://models.silero.ai/models/tts/ru/v4_ru.pt)

You can download the same files yourself and put them in that folder with their original filenames. Select that language and click **Install voices** to set up its Python packages. Library reuses the model files already in the folder.

Once installed, choose **Local voices** and pick a voice for each language you installed. Library uses a system voice for sentences in English or Russian when the corresponding local voices are missing. To choose another model, enter an OpenAI-compatible speech service URL, model name, and voice ID in Library settings.

## Tests

With Node.js 22 or later, run:

    node tests/backend.test.cjs
    node tests/reader.test.cjs
    node tests/features.test.cjs
    node --test tests/local-tts.test.cjs
    node tests/e2e-browser.mjs

The tests create their own books and temporary library. Set `CHROME_PATH` if Chrome is installed somewhere other than the default Windows location.

Run `node pack.cjs` on Windows to make an install ZIP. PDF.js and the files it ships with have their own license notices in `dist/assets/pdfjs/`.
