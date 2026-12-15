"""
GalleryService — extracted from 2_gallery_app.py

Handles: image listing/pagination, thumbnail generation, metadata extraction,
approve/disapprove/undo file moves, stats, ZIP download, daily notes.
"""
import io
import json
import logging
import math
import os
import shutil
import time
import zipfile
from datetime import datetime
from pathlib import Path
from typing import List, Optional, Dict

from PIL import Image

from backend.config import GlobalConfig
from backend.database.image_logs_storage import ImageLogsStorage

logger = logging.getLogger(__name__)

IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp"}

# Long-edge cap for gallery thumbnails. Cards render in large grid cells, so a
# 512px thumbnail looked low-res; 1024 keeps them crisp without serving the full
# multi-MB PNG. Bumping this value also invalidates the on-disk cache because the
# size is encoded into the cached filename.
THUMBNAIL_MAX = 1024


def ensure_thumbnail(original_path: Path, thumbnails_dir: Path) -> Optional[bytes]:
    """Return thumbnail bytes for ``original_path``, generating and caching if
    missing or stale.

    Module-level so the Celery worker can pre-generate thumbnails the moment a
    result image lands, instead of the first gallery view paying for a batch of
    LANCZOS resizes.
    """
    if not original_path.exists():
        return None
    thumb_path = thumbnails_dir / f"thumb_{THUMBNAIL_MAX}_{original_path.name}"
    if thumb_path.exists() and thumb_path.stat().st_mtime >= original_path.stat().st_mtime:
        return thumb_path.read_bytes()

    try:
        thumbnails_dir.mkdir(parents=True, exist_ok=True)
        with Image.open(original_path) as img:
            if img.mode in ("RGBA", "P"):
                img = img.convert("RGB")
            img.thumbnail((THUMBNAIL_MAX, THUMBNAIL_MAX), Image.Resampling.LANCZOS)
            buf = io.BytesIO()
            img.save(buf, format="JPEG", quality=85)
            data = buf.getvalue()
            thumb_path.write_bytes(data)
            return data
    except Exception as e:
        logger.error(f"Thumbnail generation failed for {original_path.name}: {e}")
        return None


class GalleryService:
    def __init__(self):
        self.output_dir = Path(GlobalConfig.OUTPUT_DIR)
        self.approved_dir = self.output_dir / "approved"
        self.disapproved_dir = self.output_dir / "disapproved"
        self.thumbnails_dir = self.output_dir / ".thumbnails"

        for d in (self.output_dir, self.approved_dir, self.disapproved_dir, self.thumbnails_dir):
            d.mkdir(parents=True, exist_ok=True)

        self.storage = ImageLogsStorage()
        self.notes_file = self.output_dir / "daily_notes.json"

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    def _dir_for_status(self, status: str) -> Path:
        if status == "approved":
            return self.approved_dir
        if status == "disapproved":
            return self.disapproved_dir
        return self.output_dir

    def _scan_dir(self, directory: Path) -> List[tuple]:
        """Scan directory, returning [(filename, mtime)] sorted newest first."""
        results = []
        try:
            with os.scandir(directory) as entries:
                for entry in entries:
                    if not entry.is_file():
                        continue
                    if Path(entry.name).suffix.lower() not in IMAGE_EXTENSIONS:
                        continue
                    try:
                        results.append((entry.name, entry.stat().st_mtime))
                    except OSError:
                        continue
        except OSError:
            pass
        results.sort(key=lambda x: x[1], reverse=True)
        return results

    # ------------------------------------------------------------------
    # Listing & pagination
    # ------------------------------------------------------------------

    def list_images(
        self,
        status: str = "pending",
        page: int = 1,
        per_page: int = 20,
        project_id: Optional[str] = None,
        persona: Optional[str] = None,
        search: Optional[str] = None,
        date_from: Optional[str] = None,
        date_to: Optional[str] = None,
        sort: str = "newest",
    ) -> dict:
        directory = self._dir_for_status(status)
        all_files = self._scan_dir(directory)  # newest first
        if project_id == "unassigned":
            assigned = self.storage.get_assigned_result_basenames()
            all_files = [(f, m) for f, m in all_files if f not in assigned]
        elif project_id:
            allowed = self.storage.get_project_result_basenames(project_id)
            all_files = [(f, m) for f, m in all_files if f in allowed]

        persona_map = self.storage.get_persona_by_result_filename()

        def matches(filename: str, mtime: float) -> bool:
            if persona and persona_map.get(filename) != persona:
                return False
            if search and search.lower() not in filename.lower():
                return False
            if date_from or date_to:
                day = datetime.fromtimestamp(mtime).strftime("%Y-%m-%d")
                if date_from and day < date_from:
                    return False
                if date_to and day > date_to:
                    return False
            return True

        all_files = [(f, m) for f, m in all_files if matches(f, m)]
        if sort == "oldest":
            all_files.reverse()

        total = len(all_files)
        pages = math.ceil(total / per_page) if total else 1
        page = max(1, min(page, pages))

        start = (page - 1) * per_page
        end = start + per_page
        slice_ = all_files[start:end]

        items = []
        for filename, mtime in slice_:
            dt = datetime.fromtimestamp(mtime)
            items.append(
                {
                    "filename": filename,
                    "path": str(directory / filename),
                    "thumbnail_url": f"/api/gallery/images/{filename}/thumbnail?status={status}",
                    "created_at": mtime,
                    "date": dt.strftime("%Y-%m-%d"),
                    "persona": persona_map.get(filename),
                }
            )

        return {"items": items, "total": total, "page": page, "pages": pages, "per_page": per_page}

    def get_available_personas(self) -> List[str]:
        return self.storage.get_distinct_personas()

    # ------------------------------------------------------------------
    # Thumbnail
    # ------------------------------------------------------------------

    def get_thumbnail(self, filename: str, status: str = "pending") -> Optional[bytes]:
        return ensure_thumbnail(self._dir_for_status(status) / filename, self.thumbnails_dir)

    # ------------------------------------------------------------------
    # Metadata extraction
    # ------------------------------------------------------------------

    def extract_metadata(self, filename: str, status: str = "pending") -> dict:
        path = self._dir_for_status(status) / filename
        metadata = {
            "seed": None,
            "prompt": None,
            "persona": None,
            "workflow": None,
            "workflow_note": "",
            "ref_image": None,
            "raw_metadata": {},
        }

        try:
            with Image.open(path) as img:
                meta = img.info
                if "prompt" in meta:
                    prompt_data = json.loads(meta["prompt"])
                    metadata["raw_metadata"] = prompt_data
                    text_nodes = []
                    for node_id, node_data in prompt_data.items():
                        inputs = node_data.get("inputs", {})
                        class_type = node_data.get("class_type", "")
                        if metadata["seed"] is None:
                            if "seed" in inputs:
                                metadata["seed"] = inputs["seed"]
                            elif "noise_seed" in inputs:
                                metadata["seed"] = inputs["noise_seed"]
                        if "text" in inputs and isinstance(inputs["text"], str):
                            text_nodes.append(inputs["text"])
                    # The positive prompt can be split across conditioning nodes
                    # ("#Prompt" / "#Environment"). Join those sections so both
                    # are shown; otherwise fall back to the first text node.
                    sectioned = [t for t in text_nodes if t.strip().startswith("#")]
                    if sectioned:
                        sectioned.sort(
                            key=lambda t: 0 if t.strip().lower().startswith(
                                ("#prompt", "#subject")
                            ) else 1
                        )
                        metadata["prompt"] = "\n\n".join(t.strip() for t in sectioned)
                    elif text_nodes:
                        metadata["prompt"] = text_nodes[0]
        except Exception as e:
            logger.debug(f"Could not extract metadata from {filename}: {e}")

        # Enrich from DB
        try:
            record = self.storage.get_execution_by_result_path(str(path))
            if record:
                metadata["persona"] = record.get("persona")
                # The DB holds both "#Prompt" and "#Environment"
                # sections). The embedded PNG workflow splits these across separate
                # CLIPTextEncode nodes, so prefer the DB copy when available.
                db_prompt = record.get("prompt")
                if db_prompt:
                    metadata["prompt"] = db_prompt
                ref_path = record.get("image_ref_path")
                if ref_path and Path(ref_path).exists():
                    metadata["ref_image"] = ref_path
                metadata["workflow"] = self._workflow_for(record)
        except Exception as e:
            logger.debug(f"Could not look up DB record for {filename}: {e}")

        if metadata["workflow"]:
            try:
                from backend.services.workflow_registry import get_note

                metadata["workflow_note"] = get_note(metadata["workflow"])
            except Exception as e:
                logger.debug(f"Could not read note for {metadata['workflow']}: {e}")

        return metadata

    def _workflow_for(self, record: dict) -> Optional[str]:
        """The workflow file behind an execution.

        Images generated before ``image_logs.workflow_name`` existed have it
        empty; for those, the review-queue row that dispatched the execution
        still knows, so fall back to it rather than showing nothing.
        """
        name = record.get("workflow_name")
        if name:
            return name
        execution_id = record.get("execution_id")
        if not execution_id:
            return None
        try:
            from backend.database.generation_requests_storage import (
                GenerationRequestsStorage,
            )

            request = GenerationRequestsStorage().get_by_execution_id(execution_id)
            return (request or {}).get("workflow_name")
        except Exception as e:
            logger.debug(f"Could not resolve workflow for {execution_id}: {e}")
            return None

    def get_ref_image(self, filename: str, status: str = "pending") -> Optional[bytes]:
        path = self._dir_for_status(status) / filename
        try:
            record = self.storage.get_execution_by_result_path(str(path))
            if not record:
                return None
            ref_path = record.get("image_ref_path")
            if not ref_path or not Path(ref_path).exists():
                return None
            return Path(ref_path).read_bytes()
        except Exception as e:
            logger.debug(f"Could not get ref image for {filename}: {e}")
            return None

    # ------------------------------------------------------------------
    # Approve / disapprove / undo
    # ------------------------------------------------------------------

    def _move_image(self, filename: str, src_dir: Path, dest_dir: Path, new_name: Optional[str] = None) -> bool:
        src_path = src_dir / filename
        if not src_path.exists():
            logger.warning(f"Source not found: {src_path}")
            return False

        final_name = new_name if new_name else filename
        if not Path(final_name).suffix.lower() in IMAGE_EXTENSIONS:
            final_name += src_path.suffix

        dest_path = dest_dir / final_name
        if dest_path.exists():
            base, ext = os.path.splitext(final_name)
            dest_path = dest_dir / f"{base}_{int(time.time())}{ext}"

        shutil.move(str(src_path), str(dest_path))

        # Move companion .txt if exists
        txt_src = src_path.with_suffix(".txt")
        if txt_src.exists():
            shutil.move(str(txt_src), str(dest_path.with_suffix(".txt")))

        # Keep DB result_image_path in sync with the file's new location. A row
        # may list several comma-joined variation paths, so rewrite only the
        # entry we just moved and leave its siblings intact.
        try:
            record = self.storage.get_execution_by_result_path(str(src_path))
            if record:
                src_str, dest_str = str(src_path), str(dest_path)
                src_base = os.path.basename(src_str)
                parts = [p for p in (record.get("result_image_path") or "").split(",") if p]
                new_parts, replaced = [], False
                for p in parts:
                    if p == src_str or os.path.basename(p) == src_base:
                        new_parts.append(dest_str)
                        replaced = True
                    else:
                        new_parts.append(p)
                if not replaced:
                    new_parts = [dest_str]
                self.storage.update_result_path(
                    execution_id=record["execution_id"],
                    result_image_path=",".join(new_parts),
                )
        except Exception as e:
            logger.warning(f"Could not update DB path after move {src_path} → {dest_path}: {e}")

        return True

    def approve_images(self, filenames: List[str], rename_map: Dict[str, str] = {}) -> dict:
        moved, failed = 0, []
        for fname in filenames:
            new_name = rename_map.get(fname) or None
            ok = self._move_image(fname, self.output_dir, self.approved_dir, new_name)
            if ok:
                moved += 1
            else:
                failed.append(fname)
        return {"moved": moved, "failed": failed}

    def disapprove_images(self, filenames: List[str]) -> dict:
        moved, failed = 0, []
        for fname in filenames:
            ok = self._move_image(fname, self.output_dir, self.disapproved_dir)
            if ok:
                moved += 1
            else:
                failed.append(fname)
        return {"moved": moved, "failed": failed}

    def delete_images(self, filenames: List[str], status: str) -> dict:
        """Permanently delete generated images from a status dir.

        For each name we unlink the result image and its ``.txt`` sidecar, then
        purge DB traces: the basename is spliced out of any execution row's
        result path and matching evaluation rows are deleted. The shared
        reference image is never touched. Delete is idempotent — a file already
        gone still counts as success. Filenames are reduced to their basename
        so a caller cannot escape the status dir via ``..``.
        """
        directory = self._dir_for_status(status)
        deleted, failed = 0, []
        for fname in filenames:
            base = os.path.basename(fname)
            if not base:
                failed.append(fname)
                continue
            try:
                img_path = directory / base
                img_path.unlink(missing_ok=True)
                img_path.with_suffix(".txt").unlink(missing_ok=True)
                self.storage.remove_result_basename(base)
                self._evaluations_storage().delete_by_basename(base)
                deleted += 1
            except Exception as e:
                logger.error(f"Failed to delete {base}: {e}")
                failed.append(fname)
        return {"deleted": deleted, "failed": failed}

    def _evaluations_storage(self):
        # Imported lazily to keep the gallery service decoupled from the
        # evaluations module at import time.
        from backend.database.evaluations_storage import EvaluationsStorage

        return EvaluationsStorage()

    def undo_action(self, filenames: List[str], from_status: str) -> dict:
        src_dir = self._dir_for_status(from_status)
        moved, failed = 0, []
        for fname in filenames:
            ok = self._move_image(fname, src_dir, self.output_dir)
            if ok:
                moved += 1
            else:
                failed.append(fname)
        return {"moved": moved, "failed": failed}

    # ------------------------------------------------------------------
    # Stats
    # ------------------------------------------------------------------

    def get_stats(self, project_id: Optional[str] = None) -> dict:
        stats: Dict[str, Dict[str, int]] = {}

        allowed: Optional[set] = None
        excluded: Optional[set] = None
        if project_id == "unassigned":
            excluded = self.storage.get_assigned_result_basenames()
        elif project_id:
            allowed = self.storage.get_project_result_basenames(project_id)

        def _scan(directory: Path, approved: bool = False):
            for fname, mtime in self._scan_dir(directory):
                if allowed is not None and fname not in allowed:
                    continue
                if excluded is not None and fname in excluded:
                    continue
                date_str = datetime.fromtimestamp(mtime).strftime("%Y-%m-%d")
                if date_str not in stats:
                    stats[date_str] = {"pending": 0, "approved": 0, "disapproved": 0}
                if approved:
                    stats[date_str]["approved"] += 1
                elif directory == self.disapproved_dir:
                    stats[date_str]["disapproved"] += 1
                else:
                    stats[date_str]["pending"] += 1

        _scan(self.output_dir)
        _scan(self.approved_dir, approved=True)
        _scan(self.disapproved_dir)

        daily = [
            {
                "date": d,
                "pending": v["pending"],
                "approved": v["approved"],
                "disapproved": v["disapproved"],
                "total": sum(v.values()),
            }
            for d, v in sorted(stats.items(), reverse=True)
        ]

        totals = {
            "pending": sum(d["pending"] for d in daily),
            "approved": sum(d["approved"] for d in daily),
            "disapproved": sum(d["disapproved"] for d in daily),
            "total": sum(d["total"] for d in daily),
        }

        return {"daily": daily, "totals": totals}

    # ------------------------------------------------------------------
    # ZIP download
    # ------------------------------------------------------------------

    def build_zip(self, filenames: Optional[List[str]] = None, date: Optional[str] = None) -> bytes:
        """Build ZIP of approved images (by explicit list or by date)."""
        if date:
            all_files = self._scan_dir(self.approved_dir)
            filenames = [
                fname
                for fname, mtime in all_files
                if datetime.fromtimestamp(mtime).strftime("%Y-%m-%d") == date
            ]

        if not filenames:
            raise ValueError("No filenames specified for ZIP")

        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            for fname in filenames:
                # Try approved first, then pending
                for directory in (self.approved_dir, self.output_dir):
                    fpath = directory / fname
                    if fpath.exists():
                        zf.write(str(fpath), arcname=fname)
                        txt = fpath.with_suffix(".txt")
                        if txt.exists():
                            zf.write(str(txt), arcname=txt.name)
                        break

        return buf.getvalue()

    # ------------------------------------------------------------------
    # Execution record lookup
    # ------------------------------------------------------------------

    def lookup_execution(self, filename: str) -> Optional[dict]:
        all_completed = self.storage.get_all_completed_executions()
        for exc in all_completed:
            if exc.get("result_image_path") and os.path.basename(exc["result_image_path"]) == filename:
                return exc
        return None

    # ------------------------------------------------------------------
    # Daily notes
    # ------------------------------------------------------------------

    def load_notes(self) -> dict:
        if self.notes_file.exists():
            try:
                return json.loads(self.notes_file.read_text())
            except Exception:
                return {}
        return {}

    def save_note(self, date_str: str, text: str) -> bool:
        notes = self.load_notes()
        notes[date_str] = text
        try:
            self.notes_file.write_text(json.dumps(notes, indent=2))
            return True
        except Exception as e:
            logger.error(f"Failed to save note: {e}")
            return False
