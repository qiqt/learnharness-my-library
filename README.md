# Library for LearnHarness

Read PDFs, EPUBs, and FB2 books in LearnHarness. Search a book, save highlights and notes, or select a passage or a page crop to discuss in a lesson. Library keeps your place and can read aloud using your system voices.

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

## Tests

With Node.js 22 or later, run:

    node tests/backend.test.cjs
    node tests/reader.test.cjs
    node tests/features.test.cjs
    node tests/e2e-browser.mjs

The tests create their own books and temporary library. Set `CHROME_PATH` if Chrome is installed somewhere other than the default Windows location.

Run `node pack.cjs` on Windows to make an install ZIP. PDF.js and the files it ships with have their own license notices in `dist/assets/pdfjs/`.
