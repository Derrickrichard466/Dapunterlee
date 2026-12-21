#!/usr/bin/env python3
import argparse
import json
import logging
import math
import os
import re
import subprocess
import sys
import threading
import time
from datetime import datetime, time as dt_time, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

try:
    import MetaTrader5 as mt5
except Exception as exc:
    mt5 = None
    MT5_IMPORT_ERROR = str(exc)
else:
    MT5_IMPORT_ERROR = None

TOKEN = ""
LOG = logging.getLogger("mt5_bridge")
_initialized = False
_init_lock = threading.Lock()
_symbols_cache = {"at": 0.0, "items": []}

TRADE_MODE_NAMES = {0: "disabled", 1: "long_only", 2: "short_only", 3: "close_only", 4: "full"}
ACCOUNT_MODE_NAMES = {0: "demo", 1: "contest", 2: "real"}


def log_event(message, **fields):
    try:
        LOG.info(json.dumps({"message": message, **fields}, default=str))
    except Exception:
        LOG.info(message)


def mt5_error():
    try:
        return str(mt5.last_error()) if mt5 else (MT5_IMPORT_ERROR or "MetaTrader5 unavailable")
    except Exception as exc:
        return str(exc)


def terminal_process_running():
    if os.name != "nt":
        return True
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    for image in ("terminal64.exe", "terminal.exe"):
        try:
            result = subprocess.run(
                ["tasklist", "/FI", f"IMAGENAME eq {image}", "/NH"],
                capture_output=True,
                text=True,
                timeout=3,
                creationflags=flags,
            )
            if image.lower() in (result.stdout or "").lower():
                return True
        except Exception:
            return True
    return False


def ensure_mt5():
    global _initialized
    if mt5 is None:
        return False, "MetaTrader5 Python package is not installed"
    with _init_lock:
        if _initialized:
            try:
                if mt5.terminal_info() is not None and mt5.account_info() is not None:
                    return True, None
            except Exception:
                pass
            try:
                mt5.shutdown()
            except Exception:
                pass
            _initialized = False
        if not terminal_process_running():
            return False, "MetaTrader 5 terminal is not running"
        terminal_path = os.environ.get("MT5_TERMINAL_PATH", "").strip()
        try:
            ok = mt5.initialize(terminal_path) if terminal_path else mt5.initialize()
        except Exception as exc:
            return False, f"MT5 initialize failed: {exc}"
        if not ok:
            return False, f"MT5 initialize failed: {mt5_error()}"
        _initialized = True
        return True, None


def account_dict():
    info = mt5.account_info()
    if info is None:
        return None
    mode = int(getattr(info, "trade_mode", -1))
    return {
        "login": int(getattr(info, "login", 0) or 0),
        "server": getattr(info, "server", ""),
        "name": getattr(info, "name", ""),
        "company": getattr(info, "company", ""),
        "currency": getattr(info, "currency", ""),
        "leverage": int(getattr(info, "leverage", 0) or 0),
        "balance": float(getattr(info, "balance", 0) or 0),
        "equity": float(getattr(info, "equity", 0) or 0),
        "margin": float(getattr(info, "margin", 0) or 0),
        "margin_free": float(getattr(info, "margin_free", 0) or 0),
        "margin_level": float(getattr(info, "margin_level", 0) or 0),
        "profit": float(getattr(info, "profit", 0) or 0),
        "credit": float(getattr(info, "credit", 0) or 0),
        "trade_allowed": bool(getattr(info, "trade_allowed", False)),
        "trade_expert": bool(getattr(info, "trade_expert", False)),
        "trade_mode": ACCOUNT_MODE_NAMES.get(mode, str(mode)),
    }


def terminal_dict():
    info = mt5.terminal_info()
    if info is None:
        return None
    return {
        "path": getattr(info, "path", ""),
        "data_path": getattr(info, "data_path", ""),
        "community_account": bool(getattr(info, "community_account", False)),
        "connected": bool(getattr(info, "connected", False)),
        "dlls_allowed": bool(getattr(info, "dlls_allowed", False)),
        "trade_allowed": bool(getattr(info, "trade_allowed", False)),
        "tradeapi_disabled": bool(getattr(info, "tradeapi_disabled", False)),
        "build": int(getattr(info, "build", 0) or 0),
        "maxbars": int(getattr(info, "maxbars", 0) or 0),
    }


def all_symbols():
    now = time.time()
    if _symbols_cache["items"] and now - _symbols_cache["at"] < 60:
        return _symbols_cache["items"]
    items = mt5.symbols_get() or []
    _symbols_cache["items"] = list(items)
    _symbols_cache["at"] = now
    return _symbols_cache["items"]


def normalize_name(value):
    return re.sub(r"[^A-Z0-9]", "", str(value or "").upper())


def symbol_aliases(query):
    raw = str(query or "").strip()
    base = raw.split(":")[-1].strip()
    values = [raw, base]
    compact = re.sub(r"[\s_\-/]+", "", base)
    values.append(compact)
    upper = compact.upper()
    if upper.endswith("USDT"):
        values.append(upper[:-4] + "USD")
    if upper.endswith("USD") and len(upper) > 3:
        values.append(upper[:-3] + "USDT")
    values.append(re.sub(r"[_]+", " ", base))
    for name in list(values):
        values.append(re.sub(r"\s+", " ", name).strip())
    result = []
    seen = set()
    for value in values:
        key = normalize_name(value)
        if key and key not in seen:
            seen.add(key)
            result.append(value)
    return result


def resolve_symbol(query):
    candidates = symbol_aliases(query)
    norm_candidates = [(value, normalize_name(value)) for value in candidates]
    best = None
    now = time.time()
    for info in all_symbols():
        name = str(getattr(info, "name", ""))
        norm_name = normalize_name(name)
        if not norm_name:
            continue
        score = 0
        for value, norm_value in norm_candidates:
            if name.upper() == value.upper():
                score = max(score, 100)
            elif norm_name == norm_value:
                score = max(score, 90)
            elif norm_name.startswith(norm_value) and len(norm_name) - len(norm_value) <= 6:
                score = max(score, 80)
            elif norm_value in norm_name and len(norm_value) >= 3:
                score = max(score, 50)
        if not score:
            continue
        try:
            tick = mt5.symbol_info_tick(name)
            if tick and tick.bid > 0 and tick.ask > 0 and abs(now - tick.time) <= 300:
                score += 50
        except Exception:
            pass
        if best is None or score > best["score"] or (score == best["score"] and len(name) < len(best["symbol"])):
            best = {"query": query, "symbol": name, "score": score}
    if best:
        try:
            mt5.symbol_select(best["symbol"], True)
        except Exception:
            pass
    return best


def symbol_dict(name):
    info = mt5.symbol_info(name)
    if info is None:
        return None
    try:
        mt5.symbol_select(name, True)
    except Exception:
        pass
    tick = mt5.symbol_info_tick(name)
    mode = int(getattr(info, "trade_mode", -1))
    tick_time = int(getattr(tick, "time", 0) or 0) if tick else 0
    tick_age = max(0, int(time.time()) - tick_time) if tick_time > 0 else None
    tick_fresh = tick_age is not None and tick_age <= 300
    return {
        "name": getattr(info, "name", name),
        "description": getattr(info, "description", ""),
        "path": getattr(info, "path", ""),
        "visible": bool(getattr(info, "visible", False)),
        "trade_mode": TRADE_MODE_NAMES.get(mode, str(mode)),
        "trade_mode_code": mode,
        "trade_allowed": bool(tick is not None and getattr(tick, "ask", 0) > 0 and getattr(tick, "bid", 0) > 0 and tick_fresh),
        "tick_fresh": tick_fresh,
        "tick_age_seconds": tick_age,
        "digits": int(getattr(info, "digits", 0) or 0),
        "point": float(getattr(info, "point", 0) or 0),
        "spread": int(getattr(info, "spread", 0) or 0),
        "volume_min": float(getattr(info, "volume_min", 0) or 0),
        "volume_max": float(getattr(info, "volume_max", 0) or 0),
        "volume_step": float(getattr(info, "volume_step", 0) or 0),
        "tick_size": float(getattr(info, "trade_tick_size", 0) or getattr(info, "point", 0) or 0),
        "tick_value": float(getattr(info, "trade_tick_value", 0) or 0),
        "contract_size": float(getattr(info, "trade_contract_size", 0) or 0),
        "currency_profit": getattr(info, "currency_profit", ""),
        "currency_margin": getattr(info, "currency_margin", ""),
        "trade_stops_level": int(getattr(info, "trade_stops_level", 0) or 0),
        "trade_freeze_level": int(getattr(info, "trade_freeze_level", 0) or 0),
        "filling_mode": int(getattr(info, "filling_mode", 0) or 0),
        "margin_initial": float(getattr(info, "margin_initial", 0) or 0),
        "margin_maintenance": float(getattr(info, "margin_maintenance", 0) or 0),
        "bid": float(getattr(tick, "bid", 0) or 0) if tick else 0,
        "ask": float(getattr(tick, "ask", 0) or 0) if tick else 0,
        "last": float(getattr(tick, "last", 0) or 0) if tick else 0,
        "time": int(getattr(tick, "time", 0) or 0) if tick else 0,
    }


def positions_list(magic=None):
    items = mt5.positions_get() or []
    result = []
    for pos in items:
        pos_magic = int(getattr(pos, "magic", 0) or 0)
        if magic not in (None, 0) and pos_magic != int(magic):
            continue
        name = getattr(pos, "symbol", "")
        info = mt5.symbol_info(name)
        tick = mt5.symbol_info_tick(name)
        result.append({
            "ticket": int(getattr(pos, "ticket", 0) or 0),
            "time": int(getattr(pos, "time", 0) or 0),
            "type": "buy" if int(getattr(pos, "type", 0) or 0) == 0 else "sell",
            "type_code": int(getattr(pos, "type", 0) or 0),
            "magic": pos_magic,
            "identifier": int(getattr(pos, "identifier", 0) or 0),
            "volume": float(getattr(pos, "volume", 0) or 0),
            "price_open": float(getattr(pos, "price_open", 0) or 0),
            "sl": float(getattr(pos, "sl", 0) or 0),
            "tp": float(getattr(pos, "tp", 0) or 0),
            "price_current": float(getattr(pos, "price_current", 0) or 0),
            "profit": float(getattr(pos, "profit", 0) or 0),
            "swap": float(getattr(pos, "swap", 0) or 0),
            "commission": float(getattr(pos, "commission", 0) or 0),
            "comment": getattr(pos, "comment", ""),
            "symbol": name,
            "tick_size": float(getattr(info, "trade_tick_size", 0) or getattr(info, "point", 0) or 0) if info else 0,
            "tick_value": float(getattr(info, "trade_tick_value", 0) or 0) if info else 0,
            "bid": float(getattr(tick, "bid", 0) or 0) if tick else 0,
            "ask": float(getattr(tick, "ask", 0) or 0) if tick else 0,
        })
    return result


def filling_mode(info):
    mode = int(getattr(info, "filling_mode", 0) or 0)
    if mode & int(getattr(mt5, "SYMBOL_FILLING_FOK", 1)):
        return int(getattr(mt5, "ORDER_FILLING_FOK", 0))
    if mode & int(getattr(mt5, "SYMBOL_FILLING_IOC", 2)):
        return int(getattr(mt5, "ORDER_FILLING_IOC", 1))
    return int(getattr(mt5, "ORDER_FILLING_RETURN", 2))


def normalize_volume(info, volume):
    step = float(getattr(info, "volume_step", 0) or 0)
    minimum = float(getattr(info, "volume_min", 0) or 0)
    maximum = float(getattr(info, "volume_max", 0) or 0)
    value = float(volume or 0)
    if step > 0:
        value = math.floor((value + 1e-9) / step) * step
        value = round(value, 8)
    if minimum > 0 and value < minimum:
        return None, f"volume {value} below minimum {minimum}"
    if maximum > 0 and value > maximum:
        value = maximum
    if value <= 0:
        return None, "volume must be positive"
    return value, None


def validate_stops(info, side, price, sl, tp):
    stops = int(getattr(info, "trade_stops_level", 0) or 0)
    point = float(getattr(info, "point", 0) or 0)
    minimum = stops * point
    if sl:
        if side == "buy" and sl >= price:
            return f"buy stop loss must be below price ({sl} >= {price})"
        if side == "sell" and sl <= price:
            return f"sell stop loss must be above price ({sl} <= {price})"
        if minimum > 0 and abs(price - sl) < minimum:
            return f"stop loss too close: minimum distance {minimum}"
    if tp:
        if side == "buy" and tp <= price:
            return f"buy take profit must be above price ({tp} <= {price})"
        if side == "sell" and tp >= price:
            return f"sell take profit must be below price ({tp} >= {price})"
        if minimum > 0 and abs(tp - price) < minimum:
            return f"take profit too close: minimum distance {minimum}"
    return None


def build_order(body):
    symbol = str(body.get("symbol") or "").strip()
    if not symbol:
        resolved = resolve_symbol(body.get("query") or "")
        symbol = resolved["symbol"] if resolved else ""
    if not symbol:
        return None, "symbol is required"
    info = mt5.symbol_info(symbol)
    if info is None:
        return None, f"symbol not found: {symbol}"
    try:
        mt5.symbol_select(symbol, True)
    except Exception:
        pass
    side = str(body.get("side") or "").strip().lower()
    if side not in ("buy", "sell"):
        return None, "side must be buy or sell"
    volume, volume_error = normalize_volume(info, body.get("volume"))
    if volume_error:
        return None, volume_error
    tick = mt5.symbol_info_tick(symbol)
    if tick is None:
        return None, f"no tick for {symbol}"
    price = float(tick.ask if side == "buy" else tick.bid)
    if price <= 0:
        return None, f"invalid market price for {symbol}"
    sl = float(body.get("sl") or 0)
    tp = float(body.get("tp") or 0)
    stop_error = validate_stops(info, side, price, sl, tp)
    if stop_error:
        return None, stop_error
    magic = int(body.get("magic") or 0)
    comment = str(body.get("comment") or "Dapunterlee")[:31]
    deviation = int(body.get("deviation") or 30)
    request = {
        "action": int(getattr(mt5, "TRADE_ACTION_DEAL")),
        "symbol": symbol,
        "volume": float(volume),
        "type": int(getattr(mt5, "ORDER_TYPE_BUY" if side == "buy" else "ORDER_TYPE_SELL")),
        "price": price,
        "deviation": deviation,
        "magic": magic,
        "comment": comment,
        "type_time": int(getattr(mt5, "ORDER_TIME_GTC")),
        "type_filling": filling_mode(info),
    }
    if sl > 0:
        request["sl"] = sl
    if tp > 0:
        request["tp"] = tp
    return {"request": request, "info": info, "price": price, "volume": volume, "side": side, "symbol": symbol}, None


def result_dict(result):
    if result is None:
        return {"ok": False, "retcode": -1, "retcode_name": "NO_RESULT", "error": mt5_error()}
    retcode = int(getattr(result, "retcode", -1) or 0)
    done = retcode in {
        int(getattr(mt5, "TRADE_RETCODE_DONE", 10009)),
        int(getattr(mt5, "TRADE_RETCODE_DONE_PARTIAL", 10010)),
        int(getattr(mt5, "TRADE_RETCODE_PLACED", 10008)),
    }
    return {
        "ok": done,
        "retcode": retcode,
        "retcode_name": "DONE" if done else "REJECTED",
        "deal": int(getattr(result, "deal", 0) or 0),
        "order": int(getattr(result, "order", 0) or 0),
        "volume": float(getattr(result, "volume", 0) or 0),
        "price": float(getattr(result, "price", 0) or 0),
        "bid": float(getattr(result, "bid", 0) or 0),
        "ask": float(getattr(result, "ask", 0) or 0),
        "comment": getattr(result, "comment", ""),
        "request_id": int(getattr(result, "request_id", 0) or 0),
    }


def place_order(body):
    built, error = build_order(body)
    if error:
        return {"ok": False, "error": error, "stage": "validate"}, 400
    request = built["request"]
    check = mt5.order_check(request)
    check_data = {
        "retcode": int(getattr(check, "retcode", -1) or 0) if check else -1,
        "comment": getattr(check, "comment", "") if check else mt5_error(),
        "margin": float(getattr(check, "margin", 0) or 0) if check else 0,
        "margin_free": float(getattr(check, "margin_free", 0) or 0) if check else 0,
        "balance": float(getattr(check, "balance", 0) or 0) if check else 0,
        "equity": float(getattr(check, "equity", 0) or 0) if check else 0,
    }
    if check is None or check_data["retcode"] not in (0, int(getattr(mt5, "TRADE_RETCODE_DONE", 10009))):
        return {
            "ok": False,
            "error": check_data["comment"] or "order check failed",
            "stage": "check",
            "check": check_data,
            "symbol": built["symbol"],
            "side": built["side"],
            "volume": built["volume"],
            "price": built["price"],
        }, 400
    if body.get("dryRun") is True:
        return {
            "ok": True,
            "dry_run": True,
            "retcode": 0,
            "retcode_name": "DRY_RUN",
            "deal": 0,
            "order": 0,
            "volume": built["volume"],
            "price": built["price"],
            "bid": float(getattr(mt5.symbol_info_tick(built["symbol"]), "bid", 0) or 0),
            "ask": float(getattr(mt5.symbol_info_tick(built["symbol"]), "ask", 0) or 0),
            "comment": "dry run",
            "check": check_data,
            "symbol": built["symbol"],
            "side": built["side"],
        }, 200
    result = result_dict(mt5.order_send(request))
    result.update({
        "symbol": built["symbol"],
        "side": built["side"],
        "request": {k: v for k, v in request.items() if k != "type_filling"},
        "check": check_data,
    })
    log_event("order sent", symbol=built["symbol"], side=built["side"], volume=built["volume"], retcode=result["retcode"])
    return result, 200 if result["ok"] else 400


def calc_order(body):
    built, error = build_order(body)
    if error:
        return {"ok": False, "error": error}, 400
    check = mt5.order_check(built["request"])
    if check is None:
        return {"ok": False, "error": mt5_error()}, 400
    return {
        "ok": True,
        "symbol": built["symbol"],
        "side": built["side"],
        "volume": built["volume"],
        "price": built["price"],
        "retcode": int(getattr(check, "retcode", -1) or 0),
        "comment": getattr(check, "comment", ""),
        "margin": float(getattr(check, "margin", 0) or 0),
        "margin_free": float(getattr(check, "margin_free", 0) or 0),
        "balance": float(getattr(check, "balance", 0) or 0),
        "equity": float(getattr(check, "equity", 0) or 0),
    }, 200


def close_position(body):
    ticket = int(body.get("ticket") or 0)
    positions = mt5.positions_get(ticket=ticket) if ticket else None
    if not positions:
        return {"ok": False, "error": f"position not found: {ticket}"}, 404
    pos = positions[0]
    symbol = getattr(pos, "symbol", "")
    info = mt5.symbol_info(symbol)
    tick = mt5.symbol_info_tick(symbol)
    if info is None or tick is None:
        return {"ok": False, "error": f"no market data for {symbol}"}, 503
    pos_type = int(getattr(pos, "type", 0) or 0)
    side = "sell" if pos_type == 0 else "buy"
    price = float(tick.bid if side == "sell" else tick.ask)
    volume = float(body.get("volume") or getattr(pos, "volume", 0) or 0)
    volume, volume_error = normalize_volume(info, volume)
    if volume_error:
        return {"ok": False, "error": volume_error}, 400
    request = {
        "action": int(getattr(mt5, "TRADE_ACTION_DEAL")),
        "position": int(getattr(pos, "ticket", 0) or 0),
        "symbol": symbol,
        "volume": volume,
        "type": int(getattr(mt5, "ORDER_TYPE_SELL" if side == "sell" else "ORDER_TYPE_BUY")),
        "price": price,
        "deviation": int(body.get("deviation") or 30),
        "magic": int(getattr(pos, "magic", 0) or 0),
        "comment": str(body.get("comment") or "Dapunterlee close")[:31],
        "type_time": int(getattr(mt5, "ORDER_TIME_GTC")),
        "type_filling": filling_mode(info),
    }
    result = result_dict(mt5.order_send(request))
    result.update({"symbol": symbol, "side": side, "ticket": ticket})
    log_event("position close sent", ticket=ticket, symbol=symbol, retcode=result["retcode"])
    return result, 200 if result["ok"] else 400


def modify_position(body):
    ticket = int(body.get("ticket") or 0)
    positions = mt5.positions_get(ticket=ticket) if ticket else None
    if not positions:
        return {"ok": False, "error": f"position not found: {ticket}"}, 404
    pos = positions[0]
    request = {
        "action": int(getattr(mt5, "TRADE_ACTION_SLTP")),
        "position": ticket,
        "symbol": getattr(pos, "symbol", ""),
        "sl": float(body.get("sl") or 0),
        "tp": float(body.get("tp") or 0),
    }
    result = result_dict(mt5.order_send(request))
    result["ticket"] = ticket
    return result, 200 if result["ok"] else 400


def close_all(body):
    magic = int(body.get("magic") or 0)
    items = positions_list(magic)
    results = []
    for item in items:
        result, status = close_position({"ticket": item["ticket"], "magic": magic})
        results.append(result)
    return {"ok": all(r.get("ok") for r in results), "count": len(results), "results": results}, 200


def daily_stats(query):
    magic = int((query.get("magic") or [0])[0] or 0)
    now = datetime.now()
    start = datetime.combine(now.date(), dt_time.min)
    deals = mt5.history_deals_get(start, now) or []
    closed = 0.0
    count = 0
    for deal in deals:
        deal_magic = int(getattr(deal, "magic", 0) or 0)
        if magic and deal_magic != magic:
            continue
        closed += float(getattr(deal, "profit", 0) or 0)
        closed += float(getattr(deal, "commission", 0) or 0)
        closed += float(getattr(deal, "swap", 0) or 0)
        count += 1
    floating = 0.0
    positions = positions_list(magic)
    for pos in positions:
        floating += pos["profit"] + pos["swap"] + pos["commission"]
    return {
        "date": now.date().isoformat(),
        "magic": magic,
        "closed_profit": closed,
        "floating_profit": floating,
        "daily_pnl": closed + floating,
        "deals": count,
        "floating_positions": len(positions),
    }


def journal_data(query):
    acct = account_dict()
    now = datetime.now()
    try:
        days = int((query.get("days") or ["3650"])[0] or 3650)
    except (TypeError, ValueError):
        days = 3650
    days = max(1, min(days, 36500))
    start = now - timedelta(days=days)
    try:
        deals = mt5.history_deals_get(start, now) or []
    except Exception as exc:
        log_event("journal history read failed", error=str(exc))
        try:
            deals = mt5.history_deals_get(now - timedelta(days=365), now) or []
        except Exception:
            deals = []
    open_ids = set()
    try:
        for pos in mt5.positions_get() or []:
            identifier = int(getattr(pos, "identifier", 0) or 0)
            ticket = int(getattr(pos, "ticket", 0) or 0)
            if identifier:
                open_ids.add(identifier)
            if ticket:
                open_ids.add(ticket)
    except Exception:
        pass
    groups = {}
    for deal in deals:
        position_id = int(getattr(deal, "position_id", 0) or 0)
        if position_id <= 0:
            continue
        deal_type = int(getattr(deal, "type", 0) or 0)
        if deal_type not in (0, 1):
            continue
        entry = int(getattr(deal, "entry", 0) or 0)
        deal_time = int(getattr(deal, "time", 0) or 0)
        price = float(getattr(deal, "price", 0) or 0)
        volume = float(getattr(deal, "volume", 0) or 0)
        deal_magic = int(getattr(deal, "magic", 0) or 0)
        item = groups.get(position_id)
        if item is None:
            item = {
                "ticket": position_id,
                "symbol": str(getattr(deal, "symbol", "") or ""),
                "magic": deal_magic,
                "profit": 0.0,
                "commission": 0.0,
                "swap": 0.0,
                "fee": 0.0,
                "in_volume": 0.0,
                "out_volume": 0.0,
                "open_time": None,
                "close_time": None,
                "first_time": deal_time or None,
                "last_time": deal_time or None,
                "open_price": None,
                "close_price": None,
                "in_type": None,
                "out_type": None,
                "has_out": False,
                "comment": "",
            }
            groups[position_id] = item
        if not item["symbol"]:
            item["symbol"] = str(getattr(deal, "symbol", "") or "")
        if not item["magic"] and deal_magic:
            item["magic"] = deal_magic
        item["profit"] += float(getattr(deal, "profit", 0) or 0)
        item["commission"] += float(getattr(deal, "commission", 0) or 0)
        item["swap"] += float(getattr(deal, "swap", 0) or 0)
        item["fee"] += float(getattr(deal, "fee", 0) or 0)
        if deal_time:
            if item["first_time"] is None or deal_time < item["first_time"]:
                item["first_time"] = deal_time
            if item["last_time"] is None or deal_time > item["last_time"]:
                item["last_time"] = deal_time
        if entry in (0, 2):
            item["in_volume"] += volume
            if item["in_type"] is None:
                item["in_type"] = deal_type
            if deal_time and (item["open_time"] is None or deal_time < item["open_time"]):
                item["open_time"] = deal_time
                item["open_price"] = price
        if entry in (1, 2, 3):
            item["has_out"] = True
            item["out_volume"] += volume
            item["out_type"] = deal_type
            if deal_time and (item["close_time"] is None or deal_time > item["close_time"]):
                item["close_time"] = deal_time
                item["close_price"] = price
            comment = str(getattr(deal, "comment", "") or "")
            if comment:
                item["comment"] = comment

    trades = []
    for position_id, item in groups.items():
        if position_id in open_ids or not item["has_out"]:
            continue
        in_type = item["in_type"] if item["in_type"] is not None else (1 - item["out_type"] if item["out_type"] is not None else 0)
        net = item["profit"] + item["commission"] + item["swap"] + item["fee"]
        if net > 1e-9:
            outcome = "win"
        elif net < -1e-9:
            outcome = "loss"
        else:
            outcome = "breakeven"
        trades.append({
            "ticket": item["ticket"],
            "symbol": item["symbol"],
            "side": "buy" if in_type == 0 else "sell",
            "volume": round(item["in_volume"] or item["out_volume"], 8),
            "openTime": item["open_time"] or item["first_time"],
            "closeTime": item["close_time"] or item["last_time"] or item["first_time"],
            "openPrice": item["open_price"] or 0,
            "closePrice": item["close_price"] or 0,
            "profit": round(item["profit"], 2),
            "commission": round(item["commission"], 2),
            "swap": round(item["swap"], 2),
            "fee": round(item["fee"], 2),
            "netProfit": round(net, 2),
            "outcome": outcome,
            "magic": item["magic"],
            "comment": item["comment"],
        })
    trades.sort(key=lambda row: row.get("closeTime") or 0, reverse=True)
    open_items = positions_list()
    floating = sum(
        float(pos.get("profit", 0) or 0) + float(pos.get("swap", 0) or 0) + float(pos.get("commission", 0) or 0)
        for pos in open_items
    )
    return {
        "ok": True,
        "account": acct,
        "trades": trades[:1000],
        "openCount": len(open_items),
        "floatingProfit": round(floating, 2),
        "historyDays": days,
        "time": now.isoformat(),
    }


SERVER_ADDRESS_ALIASES = {
    "headway-demo": "mt5.demo.trade-hw.online",
    "headway-real": "mt5.real.trade-hw.online",
}


def login_account(body):
    global _initialized
    raw_login = str(body.get("login") or "").strip()
    password = str(body.get("password") or "")
    server = str(body.get("server") or "").strip()
    if not raw_login.isdigit() or not password or not server:
        return {
            "ok": False,
            "code": "INVALID_LOGIN",
            "error": "MT5 login, password and server are required.",
        }, 400
    if mt5 is None:
        return {
            "ok": False,
            "code": "MT5_PACKAGE_MISSING",
            "error": MT5_IMPORT_ERROR or "MetaTrader5 Python package is not installed",
        }, 503
    if not terminal_process_running():
        return {
            "ok": False,
            "code": "MT5_TERMINAL_NOT_RUNNING",
            "error": "MetaTrader 5 terminal is not running.",
        }, 503

    ok, error = ensure_mt5()
    if not ok and "IPC timeout" in str(error or ""):
        time.sleep(1)
        ok, error = ensure_mt5()
    if not ok:
        return {"ok": False, "code": "MT5_NOT_CONNECTED", "error": error}, 503

    login_id = int(raw_login)
    connection_server = SERVER_ADDRESS_ALIASES.get(server.lower(), server)
    log_event("mt5 login attempt", login=login_id, server=server, connection_server=connection_server)
    try:
        logged = bool(mt5.login(login_id, password=password, server=connection_server, timeout=60000))
    except Exception as exc:
        return {
            "ok": False,
            "code": "MT5_LOGIN_FAILED",
            "error": f"MT5 login failed: {exc}",
            "account": account_dict(),
            "terminal": terminal_dict(),
        }, 400

    deadline = time.time() + 15
    term = terminal_dict()
    acct = account_dict()
    while time.time() < deadline:
        term = terminal_dict()
        acct = account_dict()
        if term and term.get("connected") and acct and int(acct.get("login") or 0) == login_id:
            break
        time.sleep(0.5)

    term = terminal_dict()
    acct = account_dict()
    connected = bool(term and term.get("connected"))
    account_ready = bool(
        acct
        and int(acct.get("login") or 0) == login_id
        and connected
    )
    if logged and account_ready:
        log_event("mt5 login succeeded", login=login_id, server=acct.get("server"))
        return {
            "ok": True,
            "code": "OK",
            "account": acct,
            "terminal": term,
        }, 200

    raw_error = mt5_error()
    log_event("mt5 login failed", login=login_id, server=server, logged=logged, connected=connected, error=raw_error)
    if logged:
        message = "MT5 accepted the login but is not connected yet. Check the server name or address and try again."
    elif "Success" in str(raw_error):
        message = "MT5 could not connect to that account. Check the login, password and server; if the broker is missing from the server list, use the broker's MT5 terminal."
    else:
        message = f"MT5 login failed: {raw_error}"
    return {
        "ok": False,
        "code": "MT5_LOGIN_FAILED",
        "error": message,
        "logged": logged,
        "connected": connected,
        "account": acct,
        "terminal": term,
    }, 400


def health():
    if mt5 is None:
        return {
            "ok": False,
            "code": "MT5_PACKAGE_MISSING",
            "error": MT5_IMPORT_ERROR or "MetaTrader5 Python package is not installed",
            "package": None,
        }
    ok, error = ensure_mt5()
    data = {
        "ok": bool(ok),
        "code": "OK" if ok else "MT5_NOT_CONNECTED",
        "error": error,
        "package": getattr(mt5, "__version__", None),
    }
    if ok:
        data["account"] = account_dict()
        data["terminal"] = terminal_dict()
    return data


def symbols(query):
    search = str((query.get("query") or [""])[0] or "").strip().upper()
    items = []
    for info in all_symbols():
        name = str(getattr(info, "name", ""))
        description = str(getattr(info, "description", ""))
        if search and search not in name.upper() and search not in description.upper():
            continue
        items.append({"name": name, "description": description, "path": getattr(info, "path", "")})
        if len(items) >= 100:
            break
    return items


def positions(query):
    magic = (query.get("magic") or [None])[0]
    return positions_list(int(magic) if magic not in (None, "") else None)


class Handler(BaseHTTPRequestHandler):
    server_version = "DapunterleeMT5/1.0"

    def log_message(self, fmt, *args):
        LOG.debug("%s - %s", self.address_string(), fmt % args)

    def send_json(self, status, payload):
        body = json.dumps(payload, default=str).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def authorized(self):
        return bool(TOKEN) and self.headers.get("X-Bridge-Token", "") == TOKEN

    def read_json(self):
        length = int(self.headers.get("Content-Length", "0") or 0)
        if length <= 0:
            return {}
        if length > 1024 * 1024:
            raise ValueError("request body too large")
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def require_mt5(self):
        ok, error = ensure_mt5()
        if not ok:
            self.send_json(503, {"ok": False, "code": "MT5_NOT_CONNECTED", "error": error})
            return False
        return True

    def do_GET(self):
        if not self.authorized():
            return self.send_json(401, {"ok": False, "error": "unauthorized"})
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)
        if parsed.path == "/health":
            return self.send_json(200, health())
        if not self.require_mt5():
            return
        if parsed.path == "/account":
            return self.send_json(200, {"ok": True, "account": account_dict(), "terminal": terminal_dict()})
        if parsed.path == "/symbols":
            return self.send_json(200, {"ok": True, "symbols": symbols(query)})
        if parsed.path == "/symbol":
            name = (query.get("name") or [""])[0]
            resolved = resolve_symbol(name)
            if not resolved:
                return self.send_json(404, {"ok": False, "error": f"symbol not found: {name}"})
            data = symbol_dict(resolved["symbol"])
            return self.send_json(200, {"ok": True, "resolved": resolved, "symbol": data})
        if parsed.path == "/positions":
            return self.send_json(200, {"ok": True, "positions": positions(query)})
        if parsed.path == "/daily":
            return self.send_json(200, {"ok": True, **daily_stats(query)})
        if parsed.path == "/journal":
            return self.send_json(200, journal_data(query))
        return self.send_json(404, {"ok": False, "error": "not found"})

    def do_POST(self):
        if not self.authorized():
            return self.send_json(401, {"ok": False, "error": "unauthorized"})
        parsed = urlparse(self.path)
        try:
            body = self.read_json()
        except Exception as exc:
            return self.send_json(400, {"ok": False, "error": str(exc)})
        try:
            if parsed.path == "/login":
                payload, status = login_account(body)
                return self.send_json(status, payload)
            if not self.require_mt5():
                return
            if parsed.path == "/resolve":
                resolved = resolve_symbol(body.get("query") or body.get("symbol") or "")
                if not resolved:
                    return self.send_json(404, {"ok": False, "error": f"symbol not found: {body.get('query') or body.get('symbol')}"})
                return self.send_json(200, {"ok": True, "resolved": resolved, "symbol": symbol_dict(resolved["symbol"])})
            if parsed.path == "/order":
                payload, status = place_order(body)
                return self.send_json(status, payload)
            if parsed.path == "/calc":
                payload, status = calc_order(body)
                return self.send_json(status, payload)
            if parsed.path == "/close":
                payload, status = close_position(body)
                return self.send_json(status, payload)
            if parsed.path == "/close-all":
                payload, status = close_all(body)
                return self.send_json(status, payload)
            if parsed.path == "/modify":
                payload, status = modify_position(body)
                return self.send_json(status, payload)
            return self.send_json(404, {"ok": False, "error": "not found"})
        except Exception as exc:
            LOG.exception("request failed")
            return self.send_json(500, {"ok": False, "error": str(exc)})


def parent_alive(parent_pid):
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.windll.kernel32
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
        kernel32.GetExitCodeProcess.restype = wintypes.BOOL
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL
        handle = kernel32.OpenProcess(0x1000, False, int(parent_pid))
        if not handle:
            return False
        try:
            code = wintypes.DWORD()
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return False
            return code.value == 259
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(parent_pid, 0)
        return True
    except OSError:
        return False


def parent_watchdog(parent_pid):
    if not parent_pid:
        return
    while True:
        time.sleep(2)
        try:
            if not parent_alive(parent_pid):
                LOG.info("parent process exited, stopping bridge")
                os._exit(0)
        except Exception:
            os._exit(0)


def main():
    global TOKEN
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=3310)
    parser.add_argument("--token", default="")
    parser.add_argument("--parent-pid", type=int, default=0)
    parser.add_argument("--log-file", default="")
    args = parser.parse_args()
    TOKEN = args.token
    if not TOKEN:
        print("bridge token is required", file=sys.stderr)
        return 2
    if args.log_file:
        os.makedirs(os.path.dirname(args.log_file), exist_ok=True)
        logging.basicConfig(
            filename=args.log_file,
            level=logging.INFO,
            format="%(asctime)s %(levelname)s %(message)s",
        )
    else:
        logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    threading.Thread(target=parent_watchdog, args=(args.parent_pid,), daemon=True).start()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    LOG.info("MT5 bridge listening on 127.0.0.1:%s", args.port)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        try:
            if mt5 is not None:
                mt5.shutdown()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
