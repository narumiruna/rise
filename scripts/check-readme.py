# /// script
# dependencies = ["markdown-it-py==4.3.0"]
# ///

from itertools import takewhile
from pathlib import Path

from markdown_it import MarkdownIt
from markdown_it.tree import SyntaxTreeNode

REQUIRED_SECTIONS = (
    "Architecture",
    "Quick Start",
    "Usage",
    "Configuration",
    "Privacy",
    "Troubleshooting",
    "Reference",
    "Contributing",
    "License",
)


def check_readme(markdown: str) -> list[str]:
    intro = []
    sections = {}
    current = intro
    for block in SyntaxTreeNode(MarkdownIt().parse(markdown)).children:
        if block.tag == "h2":
            current = sections.setdefault(block.children[0].content, [])
        else:
            current.append(block)

    errors = []
    if not any(block.tag == "h1" and block.children[0].content == "Rise" for block in intro):
        errors.append("Missing title: # Rise")
    if not any(block.type == "paragraph" for block in intro):
        errors.append("Introduce Rise before the first section.")

    for title in REQUIRED_SECTIONS:
        if title not in sections:
            errors.append(f"Missing section: ## {title}")

    if "Architecture" in sections:
        architecture = sections["Architecture"]
        if next(iter(sections)) != "Architecture":
            errors.append("Make ## Architecture the first section.")
        overview = takewhile(lambda block: block.type != "heading", architecture)
        if not any(block.type == "paragraph" for block in overview):
            errors.append("Add an explanation before the first ## Architecture subsection.")
        if not any(
            block.type == "fence" and block.info.strip() == "mermaid" and block.content.strip()
            for block in architecture
        ):
            errors.append("Add a nonempty Mermaid code block under ## Architecture.")
        if not any(
            block.tag == "h3" and block.children[0].content == "Project Structure"
            for block in architecture
        ):
            errors.append("Missing subsection under ## Architecture: ### Project Structure")
    return errors


if __name__ == "__main__":
    readme = Path(__file__).resolve().parents[1] / "README.md"
    if not readme.is_file():
        raise SystemExit("Missing README.md at the repository root.")
    errors = check_readme(readme.read_text(encoding="utf-8"))
    if errors:
        raise SystemExit("README.md:\n" + "\n".join(f"  - {error}" for error in errors))
