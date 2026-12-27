#!/usr/bin/env python3
from __future__ import annotations

import re
import sys
import tarfile
import zipfile
from email.parser import BytesParser
from pathlib import Path

FORBIDDEN_DISTRIBUTIONS = {
    "babeldoc",
    "fastapi",
    "gradio",
    "gradio-i18n",
    "gradio-pdf",
    "legacy-cgi",
    "opencv-python",
    "orjson",
    "pandas",
    "pdf2zh-next",
    "pydantic-settings",
    "rapidocr-onnxruntime",
    "ruff",
    "sse-starlette",
    "uvicorn",
}
REQUIRED_RUNTIME_FILES = {
    "service_launcher.py",
    "runtime_storage.py",
    "maintenance.py",
    "diagnostics.py",
    "task_runtime.py",
    "document_export.py",
    "pdf2zh_pro/document.py",
    "glossary_manager.py",
    "glossary_catalog.py",
    "translation_memory.py",
    "text_translation.py",
    "selection_cache.py",
    "observability.py",
    "pdf2zh_pro/pdf.py",
    "pdf2zh_pro/dual_text.py",
    "pdf2zh_pro/source_map.py",
    "pdf2zh_pro/translator/validation.py",
    "provider_models.py",
    "codex_client.py",
    "chatgpt_auth.py", "chatgpt_client.py", "chatgpt_routes.py", "chatgpt_usage.py",
    "codex_discovery.py",
    "server.py",
    "task_manager.py",
    "pdf2zh_pro/__init__.py",
    "pdf2zh_pro/translator/openai_protocol.py",
    "pdf2zh_pro/translator/codex.py",
    "pdf2zh_pro/translator/chatgpt.py",
    "pdf2zh_pro/translator/account.py",
    "babeldoc/__init__.py",
    "pdf2zh_pro/config.py",
    "pdf2zh_pro/types.py",
    "pdf2zh_pro/errors.py",
    "pdf2zh_pro/vendor-manifest.json",
    "babeldoc/format/pdf/new_parser/native_parse.py",
    "babeldoc/format/pdf/document_il/frontend/il_creater_active.py",
    "babeldoc/format/pdf/new_parser/runtime/_cmap_manifest_data.py",
    "babeldoc/format/pdf/new_parser/runtime/cmap_secure_loader.py",
    "babeldoc/format/pdf/document_il/midend/reference_filter.py",
    "babeldoc/format/pdf/new_parser/runtime/data/cmap/UniGB-UCS2-H.pickle.gz",
}
REQUIRED_LICENSE_FILES = {
    "BabelDOC-AGPL-3.0.txt",
    "pdf2zh-next-AGPL-3.0.txt",
    "RapidOCR-Apache-2.0.txt",
    "zotero-pdf2zh-pro-AGPL-3.0-or-later.txt",
}
FORBIDDEN_RUNTIME_FILES = {
    "pdf2zh_next/__init__.py",
    "pdf2zh_next_service.py",
    "rapidocr_onnxruntime/__init__.py",
    "babeldoc/main.py",
    "babeldoc/translator/translator.py",
    "babeldoc/pymupdf_compat.py",
    "pdf2zh_next/gui.py",
    "pdf2zh_next/deepseek_pricing.json",
    "pdf2zh_next/gui_translation.yaml",
    "pdf2zh_next/http_api.py",
    "pdf2zh_next/i18n.py",
}
MAX_ARTIFACT_BYTES = 32 * 1024 * 1024
GLOSSARY_DATA_DIRECTORIES = {"glossaries", "glossary-data", "glossary_data", "glossary-packs"}


def check_no_glossary_corpora(names: set[str]) -> None:
    corpora = [name for name in names if GLOSSARY_DATA_DIRECTORIES.intersection(name.split("/"))]
    if corpora:
        raise RuntimeError(f"Distribution contains downloadable glossary data: {sorted(corpora)}")


def canonicalize_name(value: str) -> str:
    return re.sub(r"[-_.]+", "-", value).lower()


def requirement_name(requirement: str) -> str:
    match = re.match(r"[A-Za-z0-9_.-]+", requirement)
    if not match:
        raise RuntimeError(f"Cannot parse requirement: {requirement}")
    return canonicalize_name(match.group(0))


def check_wheel(wheel: Path, version: str) -> None:
    if wheel.stat().st_size > MAX_ARTIFACT_BYTES:
        raise RuntimeError(f"Wheel is unexpectedly large: {wheel.stat().st_size} bytes")

    with zipfile.ZipFile(wheel) as archive:
        names = set(archive.namelist())
        metadata_files = [name for name in names if name.endswith(".dist-info/METADATA")]
        if len(metadata_files) != 1:
            raise RuntimeError(f"Expected one dist-info METADATA, found {metadata_files}")
        metadata = BytesParser().parsebytes(archive.read(metadata_files[0]))
        entry_point_files = [
            name for name in names if name.endswith(".dist-info/entry_points.txt")
        ]
        if len(entry_point_files) != 1:
            raise RuntimeError(
                f"Expected one dist-info entry_points.txt, found {entry_point_files}"
            )
        entry_points = archive.read(entry_point_files[0]).decode("utf-8")

    if metadata["Name"] != "zotero-pdf2zh-pro":
        raise RuntimeError(f"Unexpected wheel project name: {metadata['Name']}")
    if metadata["Version"] != version:
        raise RuntimeError(f"Wheel version {metadata['Version']} != {version}")
    if metadata["Author"] != "study-233":
        raise RuntimeError(f"Unexpected wheel author: {metadata['Author']}")
    if metadata["License-Expression"] != "AGPL-3.0-or-later":
        raise RuntimeError("Wheel is missing AGPL-3.0-or-later license metadata")
    project_urls = set(metadata.get_all("Project-URL", []))
    expected_urls = {
        "Repository, https://github.com/study-233/zotero-pdf2zh-pro",
        "Issues, https://github.com/study-233/zotero-pdf2zh-pro/issues",
    }
    if project_urls != expected_urls:
        raise RuntimeError(f"Unexpected project URLs: {sorted(project_urls)}")
    if entry_points.strip() != (
        "[console_scripts]\n"
        "zotero-pdf2zh-pro = service_launcher:main"
    ):
        raise RuntimeError(f"Unexpected CLI entry point: {entry_points!r}")

    requirements = {
        requirement_name(value) for value in metadata.get_all("Requires-Dist", [])
    }
    openai_requirements = [value for value in metadata.get_all("Requires-Dist", []) if requirement_name(value) == "openai"]
    if len(openai_requirements) != 1 or ">=2.32.0" not in openai_requirements[0]:
        raise RuntimeError("Wheel must require the Responses-capable OpenAI SDK >=2.32.0")
    bitstring_requirements = [value for value in metadata.get_all("Requires-Dist", []) if requirement_name(value) == "bitstring"]
    if len(bitstring_requirements) != 1 or "<5" not in bitstring_requirements[0]:
        raise RuntimeError("Wheel must retain the BitStream-compatible bitstring <5 dependency")
    unexpected = requirements & FORBIDDEN_DISTRIBUTIONS
    if unexpected:
        raise RuntimeError(f"Wheel declares forbidden dependencies: {sorted(unexpected)}")

    missing_runtime = REQUIRED_RUNTIME_FILES - names
    check_no_glossary_corpora(names)
    if missing_runtime:
        raise RuntimeError(f"Wheel is missing runtime files: {sorted(missing_runtime)}")
    unexpected_runtime = FORBIDDEN_RUNTIME_FILES & names
    if unexpected_runtime:
        raise RuntimeError(
            f"Wheel contains upstream frontend files: {sorted(unexpected_runtime)}"
        )

    for license_name in REQUIRED_LICENSE_FILES:
        if not any(name.endswith(f"/licenses/LICENSES/{license_name}") for name in names):
            raise RuntimeError(f"Wheel is missing license: {license_name}")
    if not any(name.endswith("/licenses/THIRD_PARTY_NOTICES.md") for name in names):
        raise RuntimeError("Wheel is missing THIRD_PARTY_NOTICES.md")


def check_sdist(sdist: Path, version: str) -> None:
    if sdist.stat().st_size > MAX_ARTIFACT_BYTES:
        raise RuntimeError(f"sdist is unexpectedly large: {sdist.stat().st_size} bytes")

    prefix = f"zotero_pdf2zh_pro-{version}/"
    with tarfile.open(sdist, "r:gz") as archive:
        names = set(archive.getnames())
    check_no_glossary_corpora(names)

    required = {
        f"{prefix}{name}" for name in REQUIRED_RUNTIME_FILES
    } | {
        f"{prefix}LICENSES/{name}" for name in REQUIRED_LICENSE_FILES
    } | {
        f"{prefix}THIRD_PARTY_NOTICES.md",
        f"{prefix}pyproject.toml",
    }
    missing = required - names
    if missing:
        raise RuntimeError(f"sdist is missing files: {sorted(missing)}")


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit("usage: check_pypi_artifacts.py <dist-dir> <version>")
    dist_dir = Path(sys.argv[1])
    version = sys.argv[2]
    wheel = dist_dir / f"zotero_pdf2zh_pro-{version}-py3-none-any.whl"
    sdist = dist_dir / f"zotero_pdf2zh_pro-{version}.tar.gz"
    check_wheel(wheel, version)
    check_sdist(sdist, version)
    print(f"validated PyPI artifacts for {version}")


if __name__ == "__main__":
    main()
