"""Configuration files: import Ericsson NETCONF integration scripts and 3GPP Bulk CM files into the changeset, and
export parts of the live configuration in the same formats.

Imports never touch the node: a file is parsed, checked against the node's model and compared with the live config,
site values can be substituted, and the result is staged into the changeset for the usual review and commit.
"""
from __future__ import annotations

from fastapi import APIRouter, Depends

from .devices import device_ctx

router = APIRouter(prefix="/api/cfgfiles", dependencies=[Depends(device_ctx)])
