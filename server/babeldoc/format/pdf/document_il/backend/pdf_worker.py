"""Isolate native PDF operations without importing the translation service."""

import json
import sys

import pymupdf


def main(source, output, options):
    with pymupdf.open(source) as pdf:
        if options is None:
            pdf.subset_fonts(fallback=False)
            pdf.save(output)
        else:
            pdf.save(output, **options)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], json.loads(sys.argv[3]))
