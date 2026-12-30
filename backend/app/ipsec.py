"""IPsec module — a guided, one-form IPsec/IKEv2 tunnel builder for RadioNode transport security.

The whole certificate-grade object tree is intricate, so this hides it behind a few inputs and stages
one reviewable changeset (never applied here). Model (RtnIpsec family, confirmed on BBU5216):

  ComTop:Transport=1
    ├─ IpsecProposalProfile=<n>   ipsecProposal=[{encryptionAlgorithm, integrityAlgorithm}]   (Child SA crypto)
    └─ Ikev2PolicyProfile=<n>     ikev2Proposal=[{diffieHellmanGroup, encryptionAlgorithm,
                                                  integrityAlgorithm, pseudoRandomFunction}]
                                  credential→NodeCredential, trustCategory→TrustCategory   (cert auth, optional)
  RtnL3Router:Router=1
    ├─ PeerIPv4=<n>               address=<peer gateway IP>
    └─ IpsecTunnel=<n>            localAddress→AddressIPv4, remoteAddress→PeerIPv4
         ├─ Ikev2Session=1        ikev2PolicyProfile→Ikev2PolicyProfile
         └─ IpsecPolicy=1         ipsecProposalProfile→IpsecProposalProfile,
                                  localTrafficSelector={addressRange}, remoteTrafficSelector=[{addressRange}]

Certificates (NodeCredential + TrustCategory under RcsCertM:CertM) are a prerequisite for the tunnel to
come UP; they are referenced here but their enrollment is a separate operation. The crypto defaults are a
modern, interoperable suite (AES-256-CBC + SHA2-256, DH group 14).
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Request

from . import diag
from .api import current_user
from .devices import device_ctx

CERTM = "ManagedElement=1,SystemFunctions=1,SecM=1,CertM=1"

router = APIRouter(prefix="/api/ipsec", dependencies=[Depends(device_ctx)])

# enum ref -> the MIM that defines it (for node.mom.enum_def lookups)
_ENUM_MIM = {
    "ChildSaEncryptionAlgorithm": "RtnIpsecProposalProfile", "ChildSaIntegrityAlgorithm": "RtnIpsecProposalProfile",
    "DiffieHellmanGroup": "RtnIkev2PolicyProfile", "IkeEncryptionAlgorithm": "RtnIkev2PolicyProfile",
    "IkeIntegrityAlgorithm": "RtnIkev2PolicyProfile", "PseudoRandomFunction": "RtnIkev2PolicyProfile",
}
DEFAULTS = {
    "childEncryption": "ENCR_AES_CBC_256", "childIntegrity": "AUTH_HMAC_SHA2_256_128",
    "ikeDh": "MODP_2048_GROUP_14", "ikeEncryption": "ENCR_AES_CBC_256",
    "ikeIntegrity": "AUTH_HMAC_SHA2_256_128", "ikePrf": "PRF_HMAC_SHA2_256",
}


def _simple(dn: str) -> str:
    return dn.rsplit(",", 1)[-1].split("=", 1)[0]


def _read(node: Any, dn: str) -> dict:
    try:
        m = node.get_mo(dn, children=False)
        return diag.attr_of(m) if m else {}
    except Exception:
        return {}


def _find(mos: dict, cls: str, under: str | None = None) -> list[str]:
    return sorted(d for d in mos if _simple(d) == cls and (under is None or d.startswith(under + ",")))


def _one(mos: dict, cls: str, under: str | None = None) -> str | None:
    f = _find(mos, cls, under)
    return f[0] if f else None


def _enum(node: Any, ref: str) -> list[str]:
    for mim in (_ENUM_MIM.get(ref), None, "RtnIpsec"):
        try:
            ed = node.mom.enum_def({"ref": ref, "mim": mim}) if mim else node.mom.enum_def({"ref": ref})
            if ed and ed.get("members"):
                return [m.get("name") for m in ed["members"] if m.get("name")]
        except Exception:
            continue
    return []


# ----------------------------------------------------------------- overview
def overview(rt: Any) -> dict:
    node = rt.node
    node.require()
    with node.index.lock:
        mos = dict(node.index.mos)

    def ids(cls: str, under: str | None = None):
        return [{"dn": d, "id": d.rsplit("=", 1)[-1]} for d in _find(mos, cls, under)]

    routers = []
    for r in _find(mos, "Router"):
        routers.append({
            "dn": r,
            "addresses": [{"dn": a, "address": _read(node, a).get("address")}
                          for fam in ("InterfaceIPv4",) for i in _find(mos, fam, under=r)
                          for a in _find(mos, "AddressIPv4", under=i)],
            "peers": ids("PeerIPv4", r),
            "tunnels": [{"dn": t, "id": t.rsplit("=", 1)[-1],
                         "operationalState": _read(node, t).get("operationalState")} for t in _find(mos, "IpsecTunnel", under=r)],
        })

    creds = ids("NodeCredential")
    trusts = ids("TrustCategory")
    return {
        "transport": _one(mos, "Transport"),
        "routers": routers,
        "proposalProfiles": ids("IpsecProposalProfile"),
        "policyProfiles": ids("Ikev2PolicyProfile"),
        "credentials": creds,
        "trustCategories": trusts,
        "certsReady": bool(creds) and bool(trusts),
        "enums": {k: _enum(node, k) for k in _ENUM_MIM},
        "defaults": DEFAULTS,
    }


# ----------------------------------------------------------------- plan
def ipsec_plan(rt: Any, body: dict) -> dict:
    node = rt.node
    node.require()
    with node.index.lock:
        mos = dict(node.index.mos)

    name = (body.get("name") or "EEM_IPSEC").strip()
    router = body.get("router") or _one(mos, "Router")
    transport = _one(mos, "Transport")
    local_addr = body.get("localAddress") or (_one(mos, "AddressIPv4", under=router) if router else None)
    peer_ip = (body.get("peerGatewayIp") or "").strip()
    local_ts = (body.get("localSubnet") or "").strip()
    remote_ts = (body.get("remoteSubnet") or "").strip()
    credential = body.get("credential") or None
    trust = body.get("trustCategory") or None

    d = {**DEFAULTS, **{k: v for k, v in (body.get("crypto") or {}).items() if v}}

    refuse: list[str] = []
    if not transport:
        refuse.append("No Transport MO on this node.")
    if not router or router not in mos:
        refuse.append("No virtual Router to anchor the tunnel on.")
    if not local_addr:
        refuse.append("No local IP address available; create an IPv4 address on the router first.")
    if not peer_ip:
        refuse.append("Enter the remote security gateway's IP address.")
    if not local_ts or not remote_ts:
        refuse.append("Enter both the local and remote protected subnets (e.g. 10.0.0.0/24).")

    pp = f"{transport},IpsecProposalProfile={name}"
    kp = f"{transport},Ikev2PolicyProfile={name}"
    peer = f"{router},PeerIPv4={name}"
    tun = f"{router},IpsecTunnel={name}"
    for existing in (pp, kp, peer, tun):
        if existing in mos:
            refuse.append(f"{_simple(existing)}={name} already exists; choose a different name.")

    if refuse:
        return {"ok": False, "refuse": refuse, "changes": [], "summary": {}}

    changes: list[dict] = [
        {"op": "create", "dn": pp, "attrs": {
            "ipsecProposal": [{"encryptionAlgorithm": d["childEncryption"], "integrityAlgorithm": d["childIntegrity"]}]}},
        {"op": "create", "dn": kp, "attrs": {
            "ikev2Proposal": [{"diffieHellmanGroup": d["ikeDh"], "encryptionAlgorithm": d["ikeEncryption"],
                               "integrityAlgorithm": d["ikeIntegrity"], "pseudoRandomFunction": d["ikePrf"]}],
            **({"credential": credential} if credential else {}),
            **({"trustCategory": trust} if trust else {})}},
        {"op": "create", "dn": peer, "attrs": {"address": peer_ip}},
        {"op": "create", "dn": tun, "attrs": {"localAddress": local_addr, "remoteAddress": peer}},
        {"op": "create", "dn": f"{tun},Ikev2Session=1", "attrs": {"ikev2PolicyProfile": kp}},
        {"op": "create", "dn": f"{tun},IpsecPolicy=1", "attrs": {
            "ipsecProposalProfile": pp,
            "localTrafficSelector": {"addressRange": local_ts},
            "remoteTrafficSelector": [{"addressRange": remote_ts}]}},
    ]

    err = prev = None
    try:
        node.validate_changes([dict(c) for c in changes])
    except Exception as e:
        err = str(e)
    if not err:
        try:
            prev = node.preview(changes).get("moshell")
        except Exception:
            prev = None

    warn = None if (credential and trust) else (
        "No certificate credential / trust category selected — the tunnel will stage but cannot come UP "
        "until a NodeCredential and TrustCategory are enrolled and referenced on the IKE policy profile.")
    return {"ok": not err, "refuse": [], "validationError": err, "preview": prev, "warn": warn,
            "changes": changes,
            "summary": {"router": router, "tunnel": tun, "localAddress": local_addr, "peer": peer_ip,
                        "localSubnet": local_ts, "remoteSubnet": remote_ts,
                        "ike": f"{d['ikeEncryption']} / {d['ikeIntegrity']} / {d['ikeDh']} / {d['ikePrf']}",
                        "esp": f"{d['childEncryption']} / {d['childIntegrity']}",
                        "auth": "certificate" if (credential and trust) else "certificate (not yet selected)"},
            "comment": f"IPsec tunnel {name}: {local_ts} ⇄ {remote_ts} via {peer_ip}"}


# ----------------------------------------------------------------- endpoints
@router.get("")
def ep_overview(request: Request) -> dict:
    return overview(request.state.rt)


@router.post("/plan")
def ep_plan(request: Request, body: dict) -> dict:
    return ipsec_plan(request.state.rt, body or {})


# ================================================================= certificates
# RadioNode IPsec authenticates with certificates. The simple path is "install from URI": the node pulls
# the material from an SFTP/FTP URI. Config MOs (NodeCredential, TrustCategory) are staged like everything
# else; the installs/enrollment are live actions (they operate on committed MOs and fetch remote files).


def certs_overview(rt: Any) -> dict:
    node = rt.node
    node.require()
    with node.index.lock:
        mos = dict(node.index.mos)

    def nc(dn: str) -> dict:
        a = _read(node, dn)
        return {"dn": dn, "id": dn.rsplit("=", 1)[-1],
                "subjectName": a.get("subjectName"),
                "state": a.get("certificateState") or a.get("enrollmentState") or a.get("reservedBy") and "in use" or None,
                "serialNumber": a.get("serialNumber"), "expiry": a.get("expiryDate") or a.get("notValidAfter")}

    certm = _one(mos, "CertM")
    key_info: list[str] = []
    try:
        ed = node.mom.enum_def({"ref": "KeyInfo", "mim": "RcsCertM"})
        key_info = [m.get("name") for m in (ed or {}).get("members", []) if m.get("name")]
    except Exception:
        key_info = []
    return {
        "certm": certm,
        "credentials": [nc(d) for d in _find(mos, "NodeCredential")],
        "trustCategories": [{"dn": d, "id": d.rsplit("=", 1)[-1],
                             "trustedCertificates": _read(node, d).get("trustedCertificates") or []} for d in _find(mos, "TrustCategory")],
        "trustedCertificates": [{"dn": d, "id": d.rsplit("=", 1)[-1],
                                 "subject": _read(node, d).get("subject") or _read(node, d).get("subjectName")} for d in _find(mos, "TrustedCertificate")],
        "keyInfo": key_info,
    }


def certs_plan(rt: Any, body: dict) -> dict:
    """Stage creation of a NodeCredential and/or a TrustCategory (config, reviewed in the changeset)."""
    node = rt.node
    node.require()
    with node.index.lock:
        mos = dict(node.index.mos)
    certm = _one(mos, "CertM") or CERTM
    changes: list[dict] = []
    notes: list[str] = []
    refuse: list[str] = []

    nc_id = (body.get("credentialName") or "").strip()
    if nc_id:
        dn = f"{certm},NodeCredential={nc_id}"
        if dn in mos:
            refuse.append(f"NodeCredential={nc_id} already exists.")
        else:
            attrs: dict = {}
            if body.get("subjectName"):
                attrs["subjectName"] = body["subjectName"]
            if body.get("subjectAltName"):
                attrs["subjectAltName"] = body["subjectAltName"]
            if body.get("keyInfo"):
                attrs["keyInfo"] = body["keyInfo"]
            changes.append({"op": "create", "dn": dn, "attrs": attrs})
            notes.append(f"create NodeCredential={nc_id}")

    tc_id = (body.get("trustCategoryName") or "").strip()
    if tc_id:
        dn = f"{certm},TrustCategory={tc_id}"
        if dn in mos:
            refuse.append(f"TrustCategory={tc_id} already exists.")
        else:
            trusted = body.get("trustedCertificates") or []
            if not trusted:
                refuse.append("A TrustCategory needs at least one trusted certificate; install a CA cert first.")
            else:
                changes.append({"op": "create", "dn": dn, "attrs": {"trustedCertificates": trusted}})
                notes.append(f"create TrustCategory={tc_id} with {len(trusted)} trusted cert(s)")

    if refuse:
        return {"ok": False, "refuse": refuse, "changes": [], "notes": []}
    if not changes:
        return {"ok": False, "refuse": ["Nothing to create — name a credential and/or a trust category."], "changes": [], "notes": []}

    err = prev = None
    try:
        node.validate_changes([dict(c) for c in changes])
    except Exception as e:
        err = str(e)
    if not err:
        try:
            prev = node.preview(changes).get("moshell")
        except Exception:
            prev = None
    return {"ok": not err, "refuse": [], "validationError": err, "preview": prev, "changes": changes,
            "notes": notes, "comment": "IPsec certificates: " + ", ".join(notes)}


@router.get("/certs")
def ep_certs(request: Request) -> dict:
    return certs_overview(request.state.rt)


@router.post("/certs/plan")
def ep_certs_plan(request: Request, body: dict) -> dict:
    return certs_plan(request.state.rt, body or {})


@router.post("/certs/install-trust")
def ep_install_trust(request: Request, body: dict, user: str = Depends(current_user)) -> dict:
    node = request.state.rt.node
    node.require()
    with node.index.lock:
        certm = next((d for d in node.index.mos if d.rsplit(",", 1)[-1].startswith("CertM=")), CERTM)
    params = {"uri": (body.get("uri") or "").strip(), "uriPassword": body.get("uriPassword") or "",
              "fingerprint": body.get("fingerprint") or ""}
    return node.action(certm, "installTrustedCertFromUri", params, user)


@router.post("/certs/install-credential")
def ep_install_cred(request: Request, body: dict, user: str = Depends(current_user)) -> dict:
    node = request.state.rt.node
    node.require()
    dn = body.get("credential")
    params = {"uri": (body.get("uri") or "").strip(), "uriPassword": body.get("uriPassword") or "",
              "credentialPassword": body.get("credentialPassword") or "", "fingerprint": body.get("fingerprint") or ""}
    return node.action(dn, "installCredentialFromUri", params, user)


@router.post("/certs/enroll")
def ep_enroll(request: Request, body: dict, user: str = Depends(current_user)) -> dict:
    node = request.state.rt.node
    node.require()
    return node.action(body.get("credential"), "startOnlineEnrollment", {"challengePassword": body.get("challengePassword") or ""}, user)
