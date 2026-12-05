# Library for LearnHarness

Read PDFs, EPUBs, and FB2 books in LearnHarness. Search a book, save highlights and notes, or select a passage or a page crop to discuss in a lesson. Library keeps your place and can read aloud using your system voices.

## Screenshots

![Library with a recently opened book, the inbox, and subject folders](docs/screenshots/library.png)

![English reader showing a passage from A Field Guide to Tides and a saved highlight](docs/screenshots/reader-english.png)

![Reader using a French book’s language with the Siwis voice and a saved highlight](docs/screenshots/reader.png)

## Install

1. Open **Settings → Community plugins** in LearnHarness and copy the plugins folder path.
2. Download the [Library release ZIP](https://github.com/qiqt/learnharness-my-library/releases/latest) and extract it into that folder, or clone this repository into it as `my-library`.
3. Check that the manifest is at `my-library/dist/manifest.json`. Turn on **Community plugins** if needed, click **Refresh**, and enable **Library**.
4. Open Library's settings and set **Library folder** to the folder containing your subject folders. For example, put a book at `Learning Library/History/Books/Example.epub` and choose `Learning Library`.

There is no build step. When updating, replace `dist/`, keep `data/`, and restart LearnHarness. Tested with LearnHarness 0.8.0 on Windows.

## Use it

- Library can create Markdown copies in each subject's `Text/` folder. These copies let LearnHarness read the text in a lesson. Image-only PDFs can be viewed and cropped in the reader.
- Use **Listen** to read aloud. Choose a system voice, install local voices, or configure an OpenAI-compatible speech service.
- Use **Make flashcards** on your saved highlights with LearnHarness's Flashcards plugin enabled.

## Requirements

The ZIP is ready to install in LearnHarness. Reading, search, highlights, and notes need no separate runtime, model download, or API key. The plugin bundles PDF.js 6.3.289 for PDF rendering and text extraction, and includes its own EPUB and FB2 parser. Read-aloud can use voices already available on your system.

When you use a passage in a lesson or generate flashcards, LearnHarness uses its configured model.

## Read aloud

Open a book and choose **Listen → Voices**. **Reading language** uses the language listed in an EPUB or FB2 when Library supports it. You can choose a language yourself for any book, including PDFs. Library saves that choice for the book. When no language is set or found, Library uses Russian for predominantly Cyrillic text and English otherwise.

You can pick a system voice right away. For local voices, choose **Add a language…** and click **Install voices**. Local voices require Python 3.10 or later. Model files go into `my-library/data/tts/models/`.

- English, Spanish, French, Italian, and Brazilian Portuguese share `kokoro-v1.0.int8.onnx` and `voices-v1.0.bin`. Installing any one of them makes all five available. **Enable GPU (CUDA)** adds `kokoro-v1.0.fp16-gpu.onnx` for Kokoro. [Kokoro model files](https://github.com/thewh1teagle/kokoro-onnx/releases/tag/model-files-v1.0) · [Kokoro voice credits](https://huggingface.co/hexgrad/Kokoro-82M/blob/main/VOICES.md)
- Russian uses Silero v4 with PyTorch. [Download `v4_ru.pt` from Silero](https://models.silero.ai/models/tts/ru/v4_ru.pt)

You can download the same files yourself and put them in that folder with their original filenames. Select that language and click **Install voices** to set up its Python packages. Library reuses the model files already in the folder.

Once installed, choose **Local voices** and pick a voice for the reading language. Library uses a matching system voice when one is available and the local voice for that language is missing. To choose another model, enter an OpenAI-compatible speech service URL, model name, and voice ID in Library settings.

## Tests

With Node.js 22 or later, run:

    node tests/backend.test.cjs
    node tests/reader.test.cjs
    node tests/features.test.cjs
    node --test tests/local-tts.test.cjs
    node tests/e2e-browser.mjs

The tests create their own books and temporary library. Set `CHROME_PATH` if Chrome is installed somewhere other than the default Windows location.

Run `node pack.cjs` on Windows to make an install ZIP. PDF.js and its assets have their license notices in `dist/assets/pdfjs/`. The [Liberation Sans source archive](docs/third-party/fonts-liberation_1.07.4.orig.tar.gz) ships with the ZIP.
