FROM pierrezemb/gostatic
COPY . /srv/http/
CMD ["-port","8000","-https-promote", "-enable-logging"]
