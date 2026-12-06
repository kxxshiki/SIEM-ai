import logging
from typing import Any, Dict, List

from app.services.log_parser_service import parse_file_content
from app.services.normalization_service import normalize

logger = logging.getLogger(__name__)

SUPPORTED_EXTENSIONS = (".csv", ".json", ".jsonl", ".txt", ".log", ".syslog")


class LogIngestionService:
    """Parse and normalize one or more uploaded log files."""

    @staticmethod
    def ingest_file(filename: str, content: str) -> Dict[str, Any]:
        result: Dict[str, Any] = {
            "source_file": filename,
            "total_records": 0,
            "normalized_records": 0,
            "failed_records": 0,
            "events": [],
            "errors": [],
        }

        try:
            if not filename:
                raise ValueError("Filename is required.")
            if not filename.lower().endswith(SUPPORTED_EXTENSIONS):
                raise ValueError(
                    "Unsupported file format. Supported: CSV, JSON, JSONL, TXT, LOG, SYSLOG."
                )
            if not content or not content.strip():
                raise ValueError("Uploaded file is empty.")

            parsed_records = parse_file_content(content, filename)
            if isinstance(parsed_records, dict):
                parsed_records = [parsed_records]
            if not isinstance(parsed_records, list):
                raise ValueError("Parser must return a list of records.")

            result["total_records"] = len(parsed_records)

            for index, parsed in enumerate(parsed_records, start=1):
                try:
                    if not isinstance(parsed, dict):
                        raise ValueError("Parsed record is not a dictionary.")
                    parsed = dict(parsed)
                    parsed["source_file"] = parsed.get("source_file") or filename
                    event = normalize(parsed)
                    result["events"].append(event)
                    result["normalized_records"] += 1
                except Exception as exc:
                    result["failed_records"] += 1
                    result["errors"].append({
                        "record": index,
                        "error": str(exc),
                    })

        except Exception as exc:
            logger.exception("Failed to ingest file %s", filename)
            result["errors"].append({
                "file": filename,
                "error": str(exc),
            })

        return result

    @staticmethod
    def ingest_files(files: List[Dict[str, str]]) -> Dict[str, Any]:
        combined: Dict[str, Any] = {
            "total_files": len(files),
            "processed_files": 0,
            "failed_files": 0,
            "total_records": 0,
            "normalized_records": 0,
            "failed_records": 0,
            "events": [],
            "file_results": [],
            "errors": [],
        }

        for item in files:
            filename = item.get("filename", "")
            content = item.get("content", "")
            file_result = LogIngestionService.ingest_file(filename, content)
            combined["file_results"].append(file_result)
            combined["total_records"] += file_result["total_records"]
            combined["normalized_records"] += file_result["normalized_records"]
            combined["failed_records"] += file_result["failed_records"]
            combined["events"].extend(file_result["events"])

            if file_result["errors"]:
                combined["errors"].append({
                    "filename": filename,
                    "errors": file_result["errors"],
                })

            if file_result["normalized_records"] > 0 and not file_result["errors"]:
                combined["processed_files"] += 1
            else:
                combined["failed_files"] += 1

        return combined


def ingest_file(filename: str, content: str) -> Dict[str, Any]:
    return LogIngestionService.ingest_file(filename, content)


def ingest_files(files: List[Dict[str, str]]) -> Dict[str, Any]:
    return LogIngestionService.ingest_files(files)
